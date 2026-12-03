const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { mkdir, mkdtemp, readFile, rm, stat, realpath, writeFile } = require("node:fs/promises");
const { createServer } = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { fileURLToPath, pathToFileURL } = require("node:url");
const WebSocket = require("ws");
const { Runtime, findNode, startHost, selectAgentDirectory } = require("#/host/runtime");
const { parsePort } = require("#/common");
const { probe } = require("#/ahp/client");
const { deletePiSession, listPiSessionPage } = require("#/ahp/sessions");
const { fakeModel } = require("#/test/fixtures/model.cjs");

async function bound() {
  const server = createServer();
  await new Promise((done, fail) => server.once("error", fail).listen(0, "127.0.0.1", done));
  return { port: server.address().port, close: () => new Promise((done) => server.close(done)) };
}
async function launch(t) {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi workspace ")));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const server = await bound();
  await server.close();
  return {
    node: process.execPath,
    cli: require.resolve("#/test/fixtures/host.cjs"),
    cwd,
    stateDir: path.join(cwd, "state"),
    port: server.port,
    token: randomBytes(32).toString("base64url"),
    signal: AbortSignal.timeout(30000),
  };
}

test("parse only valid loopback port numbers", () => {
  assert.equal(parsePort(" 31415 "), 31415);
  for (const input of ["", "0", "-1", "65536", "1e4", "http://localhost:31415", "127.0.0.1:31415"]) {
    assert.equal(parsePort(input), undefined);
  }
});

test("use an explicit absolute Pi profile or inherit the host's profile", () => {
  const profile = path.resolve("existing Pi profile");
  assert.equal(selectAgentDirectory(profile, "~/agent"), profile);
  assert.equal(selectAgentDirectory("", "~/agent"), "~/agent");
  assert.throws(() => selectAgentDirectory("project-relative"), /absolute path/);
});

test("start and restart a host on the same port", async (t) => {
  const options = await launch(t);
  const agentDirectory = path.join(options.cwd, "Pi profile");
  const host = await startHost({ ...options, agentDirectory });
  try {
    assert.equal(await readFile(path.join(options.stateDir, "profile-path"), "utf8"), agentDirectory);
    assert.equal(host.health.modelCount, 1);
    assert.equal(fileURLToPath(host.health.defaultDirectory), options.cwd);
    if (process.platform !== "win32")
      assert.equal((await stat(path.join(options.stateDir, "settings.json"))).mode & 0o777, 0o600);
    await assert.rejects(probe(options.port, randomBytes(32).toString("base64url")), /rejected the connection token/);
  } finally {
    await host.stop();
  }
  assert.deepEqual(await host.exit, { code: 0, signal: null });
  await assert.rejects(probe(options.port, options.token), /could not be opened/);
  const reopened = await startHost(options);
  await reopened.stop();
});

test("list and delete sessions in the current project", async (t) => {
  const options = await launch(t);
  const host = await startHost(options);
  try {
    const listener = { ...options, directory: host.health.defaultDirectory };
    const first = await listPiSessionPage(listener);
    assert.deepEqual(first, { items: [], nextCursor: "older" });
    const older = await listPiSessionPage(listener, first.nextCursor);
    assert.equal(older.items.length, 1);
    const [session] = older.items;
    assert.equal(session.title, "Project session");
    await assert.rejects(deletePiSession(listener, { resource: "ahp-session:/missing" }), /could not confirm deletion/);
    await deletePiSession(listener, session);
    assert.deepEqual((await listPiSessionPage(listener, first.nextCursor)).items, []);
  } finally {
    await host.stop();
  }
});

test("decline a port collision rather than connecting to the preexisting listener", async (t) => {
  const options = await launch(t);
  const occupied = await bound();
  t.after(occupied.close);
  await assert.rejects(startHost({ ...options, port: occupied.port }), /port .* already in use/);
});

test("lease prevents another window from using the environment at the same time", async (t) => {
  const options = await launch(t);
  const runtime = new Runtime(path.join(options.cwd, "storage"));
  const release = await runtime.acquire(() => assert.fail("lease compromised"));
  try {
    await assert.rejects(
      runtime.acquire(() => {}),
      /could not lock/i,
    );
  } finally {
    await release();
  }
  await (
    await runtime.acquire(() => {})
  )();
});

async function vscodeExchange({ port, token }, clientName, requests, turnChannel) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/?tkn=${token}`);
  const replies = [];
  const actions = [];
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Pi did not answer the test client")), 5000);
      ws.on("error", reject);
      ws.once("close", () => clearTimeout(timer));
      ws.once("open", () =>
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              channel: "ahp-root://",
              clientId: randomUUID(),
              protocolVersions: ["1.1.0"],
              clientInfo: { name: clientName },
              initialSubscriptions: ["ahp-root://"],
            },
          }),
        ),
      );
      ws.on("message", (data) => {
        const text = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
        const response = JSON.parse(text.toString("utf8"));
        const action =
          turnChannel &&
          response.method === "action" &&
          response.params.channel === turnChannel &&
          response.params.action;
        if (action) {
          actions.push(action);
          if (action.type === "chat/turnComplete") resolve([...replies, actions]);
        }
        if (response.id !== replies.length + 1) return;
        if (response.id === 1 && !response.result) return reject(new Error("Pi did not initialize the test client"));
        replies.push(response);
        const request = requests[response.id - 1];
        if (request) ws.send(JSON.stringify({ jsonrpc: "2.0", id: response.id + 1, ...request }));
        else if (turnChannel) {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "dispatchAction",
              params: {
                channel: turnChannel,
                clientSeq: 1,
                action: {
                  type: "chat/turnStarted",
                  turnId: randomUUID(),
                  startedAt: new Date().toISOString(),
                  message: { text: "Read the fixture file", origin: { kind: "user" } },
                },
              },
            }),
          );
        } else resolve(replies);
      });
    });
  } finally {
    ws.terminate();
  }
}

function assertPiBranding({ result }) {
  const root = result.snapshots.find(({ resource }) => resource === "ahp-root://");
  const pi = root?.state.agents.find(({ provider }) => provider === "pi");
  assert.equal(pi?.displayName, "Pi");
  assert.equal(pi.description, "Delegate tasks to Pi with eliasbenb/pi-vscode-agent.");
  assert(pi.models.length > 0);
}

test(
  "both VS Code clients discover Pi and share sessions through one pinned runtime across a restart",
  { skip: !process.env.PI_RUNTIME_SMOKE, timeout: 360000 },
  async (t) => {
    const options = await launch(t);
    const runtime = new Runtime(path.join(options.cwd, "storage"));
    const release = await runtime.acquire(() => assert.fail("lease compromised"));
    try {
      const { node } = await findNode(runtime.storage);
      const signal = AbortSignal.timeout(300000);
      await runtime.install(node, signal);
      assert(await runtime.installed());
      const agentDirectory = path.join(options.cwd, "isolated-pi-profile");
      const directory = path.join(agentDirectory, "sessions", "--test-project--");
      await mkdir(directory, { recursive: true });
      const model = await fakeModel();
      t.after(model.stop);
      await writeFile(
        path.join(agentDirectory, "models.json"),
        JSON.stringify({
          providers: {
            local: model.provider,
            "fixture-login": { name: "Fixture Login", oauth: "radius", baseUrl: model.provider.baseUrl },
          },
        }),
      );
      const providers = await runtime.loginProviders(node, agentDirectory, signal);
      const custom = providers.find(({ id }) => id === "fixture-login");
      assert.equal(custom?.name, "Fixture Login");
      assert.equal(custom.oauth, true);
      await assert.rejects(stat(path.join(agentDirectory, "auth.json")), { code: "ENOENT" });
      await writeFile(
        path.join(agentDirectory, "settings.json"),
        JSON.stringify({ defaultProvider: "local", defaultModel: "local-smoke" }),
      );
      const project = path.join(options.cwd, "selected workspace");
      await mkdir(project);
      await writeFile(path.join(project, "probe.txt"), "read-from-selected-project");
      const id = randomUUID();
      const file = path.join(directory, `${id}.jsonl`);
      const header = { type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: options.cwd };
      await writeFile(file, `${JSON.stringify(header)}\n`);
      const start = () => startHost({ ...options, signal, node, cli: runtime.hostCli, agentDirectory });
      const host = await start();
      const saved = `ahp-session:/${id}`;
      const draftId = randomUUID();
      const draft = `ahp-session:/${draftId}`;
      const chat = `ahp-chat:/${draftId}`;
      const list = { method: "listSessions", params: { channel: "ahp-root://" } };
      const subscribe = { method: "subscribe", params: { channel: saved } };
      const editor = "vscode-editor-window";
      const agents = "vscode-agents-window";
      try {
        assert.equal(fileURLToPath(host.health.defaultDirectory), options.cwd);
        await assert.rejects(
          probe(options.port, randomBytes(32).toString("base64url")),
          /rejected the connection token/,
        );
        const cwd = pathToFileURL(project).href;
        const [init, created, opened, , events] = await vscodeExchange(
          options,
          agents,
          [
            { method: "createSession", params: { channel: draft, provider: "pi", workingDirectories: [cwd] } },
            subscribe,
            { method: "subscribe", params: { channel: chat } },
          ],
          chat,
        );
        assert(events.some((action) => action.type === "chat/delta"));
        assert(events.some((action) => action.type === "chat/toolCallComplete"));
        assert.match(model.toolResult, /read-from-selected-project/);
        assert.equal(init.result.defaultDirectory, host.health.defaultDirectory);
        assertPiBranding(init);
        assert.equal(created.result, null);
        assert.equal(opened.result.snapshot.resource, saved);
        const [, sessions, refused] = await vscodeExchange(options, editor, [
          list,
          {
            method: "disposeSession",
            params: { channel: saved },
          },
        ]);
        assert(sessions.result.items.some((session) => session.resource === saved));
        assert(
          sessions.result.items.some(
            (session) => session.resource === draft && session.workingDirectories.includes(cwd),
          ),
        );
        assert.match(refused.error?.message ?? "", /deleting sessions from VS Code is temporarily disabled/i);
        await stat(file);
      } finally {
        await host.stop();
      }
      const restarted = await start();
      try {
        const resume = { method: "subscribe", params: { channel: chat } };
        const [[agentsInit, agentsOpened, agentsChat], [editorInit, editorOpened, editorChat]] = await Promise.all([
          vscodeExchange(options, agents, [subscribe, resume]),
          vscodeExchange(options, editor, [subscribe, resume]),
        ]);
        assertPiBranding(agentsInit);
        assertPiBranding(editorInit);
        assert.deepEqual(agentsChat.result.snapshot.state.turns, editorChat.result.snapshot.state.turns);
        assert.match(JSON.stringify(editorChat.result.snapshot.state.turns), /Smoke response/);
        assert.equal(agentsOpened.result.snapshot.resource, saved);
        assert.equal(editorOpened.result.snapshot.resource, saved);
        const listener = { ...options, signal, directory: restarted.health.defaultDirectory };
        const { items } = await listPiSessionPage(listener);
        const session = items.find((entry) => entry.resource === saved);
        assert(session);
        await deletePiSession(listener, session);
        await assert.rejects(stat(file), { code: "ENOENT" });
        assert.deepEqual(
          (await listPiSessionPage(listener)).items.map((entry) => entry.resource),
          [],
        );
        assert.deepEqual(
          (await listPiSessionPage({ ...listener, directory: pathToFileURL(project).href })).items.map(
            (entry) => entry.resource,
          ),
          [draft],
        );
      } finally {
        await restarted.stop();
      }
      await runtime.uninstall();
      assert.equal(await runtime.installed(), false);
    } finally {
      await release();
    }
  },
);
