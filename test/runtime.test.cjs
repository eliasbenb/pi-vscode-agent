const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  realpath,
  symlink,
  utimes,
  writeFile,
} = require("node:fs/promises");
const { createServer } = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { fileURLToPath, pathToFileURL } = require("node:url");
const WebSocket = require("ws");
const { Runtime, findNode, selectAgentDirectory } = require("#/host/runtime");
const { startHost } = require("#/host/process");
const { Project, assertRuntimeIdle } = require("#/host/project");
const { parsePort } = require("#/common");
const { probe } = require("#/ahp/client");
const { deletePiSession, listPiSessionPage } = require("#/ahp/sessions");
const { fakeModel } = require("#/test/fixtures/model.cjs");

async function bound(port = 0) {
  const server = createServer();
  await new Promise((done, fail) => server.once("error", fail).listen(port, "127.0.0.1", done));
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
    preload: path.resolve(__dirname, "../dist/test/host/preload.mjs"),
    cwd,
    stateDir: path.join(cwd, "state"),
    history: path.join(cwd, "workspace storage", "history"),
    agentDirectory: path.join(cwd, "Pi profile"),
    port: server.port,
    token: randomBytes(32).toString("base64url"),
    signal: AbortSignal.timeout(30000),
  };
}

const workspaceStorage = ({ cwd }, name = "workspace") =>
  path.join(cwd, "workspaceStorage", name, "eliasbenb.pi-vscode-agent");

test("parse only valid loopback port numbers", () => {
  assert.equal(parsePort(" 31415 "), 31415);
  for (const input of ["", "0", "-1", "65536", "1e4", "http://localhost:31415", "127.0.0.1:31415"]) {
    assert.equal(parsePort(input), undefined);
  }
});

test("use an explicit absolute Pi profile, or the managed profile when blank", () => {
  const profile = path.resolve("existing Pi profile");
  assert.equal(selectAgentDirectory(profile), profile);
  assert.equal(selectAgentDirectory(" "), undefined);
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
  await assert.rejects(probe(options.port, options.token), /Couldn't reach Pi/);
  const reopened = await startHost(options);
  await reopened.stop();
});

test("a listener that isn't pi-ahp never passes readiness", async (t) => {
  const options = await launch(t);
  const saved = process.env.PI_TEST_FOREIGN_HOST;
  process.env.PI_TEST_FOREIGN_HOST = "1";
  try {
    await assert.rejects(startHost(options), /didn't answer as a Pi host/);
    await assert.rejects(probe(options.port, options.token), /Couldn't reach Pi/);
  } finally {
    if (saved === undefined) delete process.env.PI_TEST_FOREIGN_HOST;
    else process.env.PI_TEST_FOREIGN_HOST = saved;
  }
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
    await assert.rejects(
      deletePiSession({ ...listener, directory: pathToFileURL(path.dirname(options.cwd)).href }, session),
      /different project directory/,
    );
    assert.deepEqual((await listPiSessionPage(listener, first.nextCursor)).items, [session]);
    await assert.rejects(
      deletePiSession(listener, { resource: "ahp-session:/missing" }),
      /Couldn't confirm the deletion/,
    );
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

test("two project hosts coexist; two windows for one project share the listener until the last closes", async (t) => {
  const options = await launch(t);
  const runtime = new Runtime(path.join(options.cwd, "storage"));
  t.mock.method(runtime, "installed", async () => true);
  Object.defineProperty(runtime, "hostCli", { value: options.cli });
  const second = path.join(options.cwd, "project-two");
  await mkdir(second);
  const [a, same, b] = await Promise.all(
    [options.cwd, options.cwd, second].map((cwd) => Project.open(runtime, cwd, workspaceStorage(options))),
  );
  const connect = (project) =>
    project.connect({
      node: options.node,
      preload: options.preload,
      profile: options.agentDirectory,
      remote: true,
      signal: options.signal,
      onFailure: assert.fail,
    });
  const [left, right, other] = await Promise.all([a, same, b].map(connect));
  try {
    assert.equal(left.port, right.port);
    assert.equal(left.token, right.token);
    assert.notEqual(left.port, other.port);
    assert.notEqual(left.token, other.token);
    assert.notEqual(left.reused, right.reused);
    assert.notEqual(a.directory, b.directory);
    await assert.rejects(
      runtime.withInstallation(options.signal, (s) => assertRuntimeIdle(runtime.storage, s)),
      /disconnect the other Pi windows/,
    );
    await left.release();
    await probe(right.port, right.token);
    await right.release();
    await assert.rejects(probe(right.port, right.token), /Couldn't reach Pi/);
    await probe(other.port, other.token);
  } finally {
    await Promise.all([left, right, other].map((lease) => lease.release()));
  }
  await runtime.withInstallation(options.signal, (s) => assertRuntimeIdle(runtime.storage, s));
});

test("two workspaces that select the same folder never share a host or its history", async (t) => {
  const options = await launch(t);
  const runtime = new Runtime(path.join(options.cwd, "storage"));
  t.mock.method(runtime, "installed", async () => true);
  Object.defineProperty(runtime, "hostCli", { value: options.cli });
  const [folder, again, file] = await Promise.all(
    ["folder", "folder", "code-workspace"].map((name) =>
      Project.open(runtime, options.cwd, workspaceStorage(options, name)),
    ),
  );
  assert.equal(folder.folderId, file.folderId);
  assert.equal(folder.id, again.id);
  assert.notEqual(folder.id, file.id);
  assert.notEqual(folder.directory, file.directory);
  assert.equal(folder.history, again.history);
  assert.notEqual(folder.history, file.history);
  assert(folder.history.startsWith(workspaceStorage(options, "folder") + path.sep));
  assert(file.history.startsWith(workspaceStorage(options, "code-workspace") + path.sep));
  const connect = (project) =>
    project.connect({
      node: options.node,
      preload: options.preload,
      profile: options.agentDirectory,
      remote: false,
      signal: options.signal,
      onFailure: assert.fail,
    });
  const [left, right, other] = await Promise.all([folder, again, file].map(connect));
  try {
    assert.equal(left.port, right.port);
    assert.equal(left.token, right.token);
    assert.notEqual(left.port, other.port);
    assert.notEqual(left.token, other.token);
    for (const project of [folder, file]) {
      assert.equal(await readFile(path.join(project.directory, "ahp", "history-path"), "utf8"), project.history);
      if (process.platform !== "win32") assert.equal((await stat(project.history)).mode & 0o777, 0o700);
    }
  } finally {
    await Promise.all([left, right, other].map((lease) => lease.release()));
  }
});

test("a managed profile attaches every window to the host's credential broker", async (t) => {
  const options = await launch(t);
  const runtime = new Runtime(path.join(options.cwd, "storage"));
  t.mock.method(runtime, "installed", async () => true);
  Object.defineProperty(runtime, "hostCli", { value: options.cli });
  const project = await Project.open(runtime, options.cwd, workspaceStorage(options));
  const credentials = { read: async () => "{}", lock: async () => ({ text: "{}", commit: async () => {} }) };
  const connect = (extra) =>
    project.connect({
      node: options.node,
      preload: options.preload,
      remote: false,
      signal: options.signal,
      onFailure: assert.fail,
      ...extra,
    });
  await assert.rejects(connect({}), /credential source/);
  const [first, second] = await Promise.all([connect({ credentials }), connect({ credentials })]);
  try {
    assert.notEqual(first.reused, second.reused);
    assert(first.broker && second.broker);
    const ahp = path.join(project.directory, "ahp");
    assert.equal(await readFile(path.join(ahp, "profile-path"), "utf8"), runtime.managedProfile);
    if (process.platform !== "win32") assert.equal((await stat(path.join(ahp, "broker.json"))).mode & 0o777, 0o600);
    await assert.rejects(connect({ profile: options.agentDirectory }), /different settings/);
  } finally {
    await Promise.all([first.release(), second.release()]);
  }
});

test("a project recovers from an expired lease even if its old host metadata is unreadable", async (t) => {
  const options = await launch(t);
  const runtime = new Runtime(path.join(options.cwd, "storage"));
  t.mock.method(runtime, "installed", async () => true);
  Object.defineProperty(runtime, "hostCli", { value: options.cli });
  const project = await Project.open(runtime, options.cwd, workspaceStorage(options));
  const connect = () =>
    project.connect({
      node: options.node,
      preload: options.preload,
      profile: options.agentDirectory,
      remote: false,
      signal: options.signal,
      onFailure: assert.fail,
    });
  const old = await connect();
  const live = path.join(project.directory, "live");
  const members = (await readdir(live)).filter((name) => name.startsWith("window-"));
  await Promise.all(members.map((member) => utimes(path.join(live, member), 1, 1)));
  await writeFile(path.join(live, "host.json"), "{");
  const fresh = await connect();
  try {
    assert.equal(fresh.reused, false);
    assert.equal(fresh.port, old.port);
    await old.release(); // The expired member cannot remove the new one.
    await probe(fresh.port, fresh.token);
  } finally {
    await fresh.release();
  }
});

test("a previously used automatic port can be replaced without reusing another listener", async (t) => {
  const options = await launch(t);
  const runtime = new Runtime(path.join(options.cwd, "storage"));
  t.mock.method(runtime, "installed", async () => true);
  Object.defineProperty(runtime, "hostCli", { value: options.cli });
  const project = await Project.open(runtime, options.cwd, workspaceStorage(options));
  const connect = (port) =>
    project.connect({
      node: options.node,
      preload: options.preload,
      profile: options.agentDirectory,
      remote: false,
      port,
      signal: options.signal,
      onFailure: assert.fail,
    });
  const first = await connect();
  await first.release();
  const occupied = await bound(first.port);
  try {
    await assert.rejects(connect(first.port), /already in use/);
    const reopened = await connect();
    try {
      assert.notEqual(reopened.port, first.port);
      assert.equal(reopened.token, first.token);
      await probe(reopened.port, reopened.token);
    } finally {
      await reopened.release();
    }
  } finally {
    await occupied.close();
  }
});

async function vscodeExchange({ port, token }, clientName, requests, { turnChannel } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/?tkn=${token}`);
  const replies = [];
  const actions = [];
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Pi did not answer the test client")), 5000);
      ws.on("error", reject);
      ws.once("close", () => clearTimeout(timer));
      const clientId = randomUUID();
      const channel = "ahp-root://";
      const send = (id, method, params) => ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      ws.once("open", () =>
        send(1, "initialize", {
          channel,
          clientId,
          protocolVersions: ["1.1.0"],
          clientInfo: { name: clientName },
          initialSubscriptions: [channel],
        }),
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
    await mkdir(runtime.storage, { recursive: true });
    const signal = AbortSignal.timeout(300000);
    const { node } = await findNode(runtime.storage);
    const cli = runtime.hostCli;
    if (process.env.PI_RUNTIME_SMOKE === "1") {
      await runtime.withInstallation(signal, (signal) => runtime.install(node, signal));
    } else {
      await mkdir(runtime.directory);
      await symlink(
        path.resolve(process.env.PI_RUNTIME_SMOKE, "node_modules"),
        path.join(runtime.directory, "node_modules"),
        "junction",
      );
    }
    assert(await runtime.installed());
    {
      const agentDirectory = path.join(options.cwd, "isolated-pi-profile");
      const directory = path.join(options.history, "sessions");
      await mkdir(directory, { recursive: true });
      await mkdir(agentDirectory);
      const model = await fakeModel();
      t.after(model.stop);
      const { apiKey, ...keyless } = model.provider;
      let vault = JSON.stringify({ local: { type: "api_key", key: apiKey } });
      const credentials = {
        read: async () => vault,
        lock: async () => ({
          text: vault,
          commit: async (next) => {
            if (next !== undefined) vault = next;
          },
        }),
      };
      await writeFile(
        path.join(agentDirectory, "models.json"),
        JSON.stringify({
          providers: {
            local: keyless,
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
      const project = options.cwd;
      const otherProject = path.join(project, "other-project");
      await mkdir(otherProject);
      await writeFile(path.join(project, "probe.txt"), "read-from-selected-project");
      const id = randomUUID();
      const file = path.join(directory, `${id}.jsonl`);
      const header = { type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: options.cwd };
      await writeFile(file, `${JSON.stringify(header)}\n`);
      const otherId = randomUUID();
      await writeFile(
        path.join(directory, `${otherId}.jsonl`),
        `${JSON.stringify({ ...header, id: otherId, cwd: otherProject })}\n`,
      );
      const start = (port = options.port) =>
        startHost({ ...options, port, signal, node, cli, agentDirectory, credentials, remote: true });
      const host = await start(0);
      options.port = host.port;
      assert.equal(JSON.parse(await readFile(path.join(options.stateDir, "settings.json"), "utf8")).port, host.port);
      const saved = `ahp-session:/${id}`;
      const draftId = randomUUID();
      const draft = `ahp-session:/${draftId}`;
      const chat = `ahp-chat:/${draftId}`;
      const openChat = { method: "subscribe", params: { channel: chat } };
      const usage = { inputTokens: 2500, outputTokens: 5, cacheReadTokens: 1800, model: "local/local-smoke" };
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
        const attempt = (workingDirectories) => ({
          method: "createSession",
          params: {
            channel: `ahp-session:/${randomUUID()}`,
            provider: "pi",
            workingDirectories,
          },
        });
        // A chat starts in whichever folder the client sends, and a remote window's own vscode-remote: folder
        // reaches Pi as a path it can use.
        const otherCwd = pathToFileURL(otherProject).href;
        const foreign = [];
        for (const [client, folder] of [
          [agents, otherCwd],
          [editor, `vscode-remote://wsl%2Bfixture${new URL(otherCwd).pathname}`],
        ]) {
          const request = attempt([folder]);
          const [, created] = await vscodeExchange(options, client, [request]);
          assert.equal(created.result, null);
          foreign.push(request.params.channel);
        }
        const [, reopened] = await vscodeExchange(options, agents, [
          { method: "subscribe", params: { channel: `ahp-session:/${otherId}` } },
        ]);
        assert.equal(reopened.result.snapshot.resource, `ahp-session:/${otherId}`);
        const [init, created, opened, , events] = await vscodeExchange(
          options,
          editor,
          [
            // Stable's native remote picker can omit workingDirectories entirely.
            { method: "createSession", params: { channel: draft, provider: "pi" } },
            subscribe,
            openChat,
          ],
          { turnChannel: chat },
        );
        assert(events.some((action) => action.type === "chat/delta"));
        assert(events.some((action) => action.type === "chat/toolCallComplete"));
        assert.deepEqual(events.findLast((action) => action.type === "chat/usage")?.usage, usage);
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
        for (const channel of [...foreign, `ahp-session:/${otherId}`])
          assert(
            sessions.result.items.some(
              (session) => session.resource === channel && session.workingDirectories.includes(otherCwd),
            ),
            channel,
          );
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
        const [[agentsInit, agentsOpened, agentsChat], [editorInit, editorOpened, editorChat]] = await Promise.all([
          vscodeExchange(options, agents, [subscribe, openChat]),
          vscodeExchange(options, editor, [subscribe, openChat]),
        ]);
        assertPiBranding(agentsInit);
        assertPiBranding(editorInit);
        const { turns } = editorChat.result.snapshot.state;
        assert.deepEqual(agentsChat.result.snapshot.state.turns, turns);
        assert.match(JSON.stringify(turns), /Smoke response/);
        assert.deepEqual(turns.at(-1).usage, usage);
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
          [draft],
        );
        await assert.rejects(
          listPiSessionPage({ ...listener, directory: pathToFileURL(otherProject).href }),
          /different project directory/,
        );
      } finally {
        await restarted.stop();
      }
      const other = await startHost({
        ...options,
        port: 0,
        signal,
        node,
        cli,
        agentDirectory,
        credentials,
        remote: true,
        stateDir: path.join(options.cwd, "other-state"),
        history: path.join(options.cwd, "other workspace storage", "history"),
      });
      try {
        const otherOptions = { ...options, port: other.port };
        const [, listed, reopened] = await vscodeExchange(otherOptions, editor, [
          list,
          { method: "subscribe", params: { channel: draft } },
        ]);
        assert.deepEqual(listed.result.items, []);
        assert(reopened.error);
      } finally {
        await other.stop();
      }
      await assert.rejects(readdir(path.join(agentDirectory, "sessions")), { code: "ENOENT" });
      await assert.rejects(stat(path.join(agentDirectory, "auth.json")), { code: "ENOENT" });
      await runtime.withInstallation(signal, () => runtime.uninstall());
      assert.equal(await runtime.installed(), false);
    }
  },
);
