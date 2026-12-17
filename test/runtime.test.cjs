const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { mkdir, mkdtemp, readdir, readFile, rm, stat, realpath, writeFile } = require("node:fs/promises");
const { createServer } = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { fileURLToPath, pathToFileURL } = require("node:url");
const WebSocket = require("ws");
const { Runtime } = require("#/host/runtime");
const { parseProfileDirectory } = require("#/host/profile");
const { startHost } = require("#/host/process");
const { WorkspaceHost, assertRuntimeIdle, forgetWorkspace, hostsRunning } = require("#/host/workspace-host");
const { parsePort } = require("#/common");
const { probe } = require("#/ahp/client");
const { deleteSession, listSessions } = require("#/ahp/sessions");
const { fakeModel } = require("#/test/fixtures/model.cjs");

async function bound(port = 0) {
  const server = createServer();
  await new Promise((done, fail) => server.once("error", fail).listen(port, "127.0.0.1", done));
  return { port: server.address().port, close: () => new Promise((done) => server.close(done)) };
}
const template = path.resolve(__dirname, "../runtime");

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
    profileDirectory: path.join(cwd, "Pi profile"),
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

test("use an explicit absolute Pi profile, or the managed profile when blank", () => {
  const profile = path.resolve("existing Pi profile");
  assert.equal(parseProfileDirectory(profile), profile);
  assert.equal(parseProfileDirectory(" "), undefined);
  assert.throws(() => parseProfileDirectory("project-relative"), /absolute path/);
});

test("start and restart a host on the same port", async (t) => {
  const options = await launch(t);
  const host = await startHost(options);
  try {
    assert.equal(await readFile(path.join(options.stateDir, "profile-path"), "utf8"), options.profileDirectory);
    assert.equal(host.health.modelCount, 1);
    if (process.platform !== "win32")
      assert.equal((await stat(path.join(options.stateDir, "settings.json"))).mode & 0o777, 0o600);
    await assert.rejects(
      probe({ port: options.port, token: randomBytes(32).toString("base64url") }),
      /rejected the connection token/,
    );
  } finally {
    await host.stop();
  }
  assert.deepEqual(await host.exit, { code: 0, signal: null });
  await assert.rejects(probe(options), /Couldn't reach Pi/);
  const reopened = await startHost(options);
  await reopened.stop();
});

test("a listener that isn't pi-ahp never passes readiness", async (t) => {
  const options = await launch(t);
  const saved = process.env.PI_TEST_FOREIGN_HOST;
  process.env.PI_TEST_FOREIGN_HOST = "1";
  try {
    await assert.rejects(startHost(options), /didn't answer as a Pi host/);
    await assert.rejects(probe(options), /Couldn't reach Pi/);
  } finally {
    if (saved === undefined) delete process.env.PI_TEST_FOREIGN_HOST;
    else process.env.PI_TEST_FOREIGN_HOST = saved;
  }
});

test("list and delete the workspace's sessions, whichever folder they started in", async (t) => {
  const options = await launch(t);
  const host = await startHost(options);
  try {
    const first = await listSessions(options);
    assert.deepEqual(
      first.items.map(({ title }) => title),
      ["Other project"],
    );
    assert.equal(first.nextCursor, "older");
    const older = await listSessions(options, first.nextCursor);
    assert.equal(older.items.length, 1);
    const [session] = older.items;
    assert.equal(session.title, "Project session");
    await assert.rejects(deleteSession(options, { resource: "ahp-session:/missing" }), /Couldn't confirm the deletion/);
    await deleteSession(options, session);
    assert.deepEqual((await listSessions(options, first.nextCursor)).items, []);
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

async function workspaceRuntime(t) {
  const options = await launch(t);
  const runtime = Runtime.load(path.join(options.cwd, "storage"), template);
  t.mock.method(runtime, "installed", async () => true);
  Object.defineProperty(runtime, "hostCli", { value: options.cli });
  const start = (workspace, extra = {}) =>
    workspace.start({
      node: options.node,
      preload: options.preload,
      profile: options.profileDirectory,
      signal: options.signal,
      onFailure: assert.fail,
      ...extra,
    });
  return { options, runtime, start };
}

test("a folder and a workspace file with that folder each have their own host, token and history", async (t) => {
  const { options, runtime, start } = await workspaceRuntime(t);
  const folder = pathToFileURL(options.cwd).href;
  const file = pathToFileURL(path.join(options.cwd, "project.code-workspace")).href;
  const [alone, again, inFile] = await Promise.all(
    [folder, folder, file].map((identity) => WorkspaceHost.open(runtime, identity, options.cwd)),
  );
  assert.equal(alone.directory, again.directory);
  assert.notEqual(alone.directory, inFile.directory);
  assert(alone.history.startsWith(path.join(runtime.storage, "workspaces") + path.sep));
  const hosts = await Promise.all([alone, inFile].map((workspace) => start(workspace)));
  try {
    assert.notEqual(hosts[0].port, hosts[1].port);
    assert.notEqual(hosts[0].token, hosts[1].token);
    for (const workspace of [alone, inFile]) {
      const ahp = path.join(workspace.directory, "ahp");
      assert.equal(await readFile(path.join(ahp, "history-path"), "utf8"), workspace.history);
      assert.deepEqual(JSON.parse(await readFile(path.join(workspace.directory, "workspace.json"), "utf8")), {
        uri: workspace.identity,
      });
      if (process.platform !== "win32") assert.equal((await stat(workspace.history)).mode & 0o777, 0o700);
    }
  } finally {
    await Promise.all(hosts.map((host) => host.stop()));
  }
});

test("a workspace runs one host at a time; a reloading window waits for the old one to stop", async (t) => {
  const { options, runtime, start } = await workspaceRuntime(t);
  const workspace = await WorkspaceHost.open(runtime, pathToFileURL(options.cwd).href, options.cwd);
  const first = await start(workspace);
  await assert.rejects(
    runtime.withInstallation(options.signal, () => assertRuntimeIdle(runtime)),
    /disconnect the other Pi windows/,
  );
  let replaced = false;
  const second = start(workspace).then((host) => {
    replaced = true;
    return host;
  });
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(replaced, false, "the second start waits for the workspace's lock");
  await probe(first);
  await first.stop();
  const next = await second;
  try {
    assert.equal(next.port, first.port, "Chat finds the host at the same address");
    assert.equal(next.token, first.token);
    await probe(next);
  } finally {
    await next.stop();
  }
  await runtime.withInstallation(options.signal, () => assertRuntimeIdle(runtime));
});

test("the install is named after the shipped lockfile, and replaces earlier versions' installs", async (t) => {
  const { options, runtime, start } = await workspaceRuntime(t);
  assert.match(path.basename(runtime.directory), /^runtime-[a-f0-9]{16}$/);
  assert.equal(Runtime.load(runtime.storage, template).directory, runtime.directory);
  assert.match(runtime.label, /^pi-ahp \d+\.\d+\.\d+ \/ Pi \d+\.\d+\.\d+$/);
  const node = runtime.managedNode?.directory;
  const earlier = ["runtime-0.6.5-1.8.0", "runtime-0123456789abcdef.backup-1", "node-v22.0.0-linux-x64"];
  const kept = [path.basename(runtime.directory), "profile", ...(node ? [path.basename(node)] : [])];
  for (const name of [...earlier, ...kept]) await mkdir(path.join(runtime.storage, name), { recursive: true });

  const host = await start(await WorkspaceHost.open(runtime, pathToFileURL(options.cwd).href, options.cwd));
  assert.equal(await hostsRunning(runtime), true);
  await host.stop();
  assert.equal(await hostsRunning(runtime), false);
  await runtime.removeOthers();
  assert.deepEqual((await readdir(runtime.storage)).sort(), [...kept, "installation", "workspaces"].sort());
});

test("the host reports when it stops by itself, but not when the window stops it", async (t) => {
  const { options, runtime, start } = await workspaceRuntime(t);
  const workspace = await WorkspaceHost.open(runtime, pathToFileURL(options.cwd).href, options.cwd);
  const failure = Promise.withResolvers();
  const host = await start(workspace, { onFailure: failure.resolve });
  process.kill(Number(await readFile(path.join(workspace.directory, "ahp", "pid"), "utf8")), "SIGTERM");
  assert.match((await failure.promise).message, /Pi stopped/);
  await host.stop();
  const quiet = await start(workspace);
  await quiet.stop();
});

test("a managed profile serves Pi's credentials through the window's broker", async (t) => {
  const { options, runtime, start } = await workspaceRuntime(t);
  const workspace = await WorkspaceHost.open(runtime, pathToFileURL(options.cwd).href, options.cwd);
  const credentials = { read: async () => "{}", lock: async () => ({ text: "{}", commit: async () => {} }) };
  const host = await start(workspace, { profile: credentials, remote: true });
  try {
    const ahp = path.join(workspace.directory, "ahp");
    assert.equal(await readFile(path.join(ahp, "profile-path"), "utf8"), runtime.managedProfile);
    assert.equal(await readFile(path.join(ahp, "remote"), "utf8"), "1");
    if (process.platform !== "win32") assert.equal((await stat(path.join(ahp, "broker.json"))).mode & 0o777, 0o600);
  } finally {
    await host.stop();
  }
});

test("a previously used automatic port can be replaced; a chosen port can't", async (t) => {
  const { options, runtime, start } = await workspaceRuntime(t);
  const identity = pathToFileURL(options.cwd).href;
  const workspace = await WorkspaceHost.open(runtime, identity, options.cwd);
  const first = await start(workspace);
  await first.stop();
  const occupied = await bound(first.port);
  try {
    await assert.rejects(start(workspace, { port: first.port }), /already in use/);
    const reopened = await start(workspace);
    try {
      assert.notEqual(reopened.port, first.port);
      assert.equal(reopened.token, first.token);
      await probe(reopened);
    } finally {
      await reopened.stop();
    }
  } finally {
    await occupied.close();
  }
  await forgetWorkspace(runtime, identity, options.signal);
  const fresh = await start(workspace);
  try {
    assert.notEqual(fresh.token, first.token, "a forgotten workspace gets a new token");
  } finally {
    await fresh.stop();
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
  "both VS Code clients discover Pi and share the workspace's sessions through the locked runtime across a restart",
  { skip: !process.env.PI_RUNTIME_SMOKE, timeout: 360000 },
  async (t) => {
    const options = await launch(t);
    const runtime = Runtime.load(path.join(options.cwd, "storage"), template);
    await mkdir(runtime.storage, { recursive: true });
    const signal = AbortSignal.timeout(300000);
    const tools = await runtime.resolveNode(true, signal);
    assert(tools, "The smoke test installs Pi with this machine's Node.js and npm.");
    const { node } = tools;
    const cli = runtime.hostCli;
    await runtime.withInstallation(signal, (signal) => runtime.install(tools, signal));
    assert(await runtime.installed());
    {
      const profile = path.join(options.cwd, "logout-profile");
      const authFile = path.join(profile, "auth.json");
      const keep = { type: "api_key", key: "second-fixture-key" };
      await mkdir(profile);
      await writeFile(
        authFile,
        JSON.stringify({ "fixture-logout": { type: "api_key", key: "first-fixture-key" }, keep }),
      );
      await runtime.logout(node, profile, "fixture-logout", signal);
      assert.deepEqual(JSON.parse(await readFile(authFile, "utf8")), { keep });
    }
    {
      const profileDirectory = path.join(options.cwd, "isolated-pi-profile");
      const directory = path.join(options.history, "sessions");
      await mkdir(directory, { recursive: true });
      await mkdir(profileDirectory);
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
        path.join(profileDirectory, "models.json"),
        JSON.stringify({
          providers: {
            local: keyless,
            "fixture-login": { name: "Fixture Login", oauth: "radius", baseUrl: model.provider.baseUrl },
          },
        }),
      );
      const providers = await runtime.loginProviders(node, profileDirectory, signal);
      const custom = providers.find(({ id }) => id === "fixture-login");
      assert.equal(custom?.name, "Fixture Login");
      assert.equal(custom.oauth, true);
      await assert.rejects(stat(path.join(profileDirectory, "auth.json")), { code: "ENOENT" });
      await writeFile(
        path.join(profileDirectory, "settings.json"),
        JSON.stringify({ defaultProvider: "local", defaultModel: "local-smoke" }),
      );
      const sdkReport = path.join(options.cwd, "sdk-credentials.json");
      const extensionDir = path.join(profileDirectory, "extensions");
      await mkdir(extensionDir);
      const sdkProbe = `
const models = await ModelRuntime.create({ allowModelNetwork: false });
const available = (await models.getAvailable()).some(({ provider }) => provider === "local");`;
      await writeFile(
        path.join(extensionDir, "credential-probe.ts"),
        `
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";

let probe;
export default function (pi) {
  pi.on("session_start", () => probe ??= run());
}

async function run() {
  let report;
  try {
    ${sdkProbe}
    const script = ${JSON.stringify(`import { ModelRuntime } from "@earendil-works/pi-coding-agent";\n${sdkProbe}\nconsole.log(JSON.stringify(available));`)};
    const child = spawn(process.execPath, ["--input-type=module", "--eval", script], {
      cwd: ${JSON.stringify(runtime.directory)}, detached: true, signal: AbortSignal.timeout(10000),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => stdout += chunk);
    child.stderr.on("data", (chunk) => stderr += chunk);
    const [code] = await once(child, "close");
    if (code !== 0) throw new Error(stderr);
    report = { inProcess: available, childProcess: JSON.parse(stdout) };
  } catch (error) {
    report = { error: String(error) };
  }
  await writeFile(${JSON.stringify(sdkReport)}, JSON.stringify(report));
}
`,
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
        startHost({ ...options, port, signal, node, cli, profileDirectory, credentials, remote: true });
      const host = await start(0);
      options.port = host.port;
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
        await assert.rejects(
          probe({ port: options.port, token: randomBytes(32).toString("base64url") }),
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
        // A host serves a workspace, not a folder: a chat starts in whichever folder the client sends, and a
        // remote window's own vscode-remote: folder reaches Pi as a path it can use.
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
        assert.deepEqual(JSON.parse(await readFile(sdkReport, "utf8")), { inProcess: true, childProcess: true });
        assert.equal(fileURLToPath(init.result.defaultDirectory), options.cwd);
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
        const listener = { port: options.port, token: options.token, signal };
        const { items } = await listSessions(listener);
        const session = items.find((entry) => entry.resource === saved);
        assert(session);
        await deleteSession(listener, session);
        await assert.rejects(stat(file), { code: "ENOENT" });
        assert.deepEqual(
          new Set((await listSessions(listener)).items.map((entry) => entry.resource)),
          new Set([draft, `ahp-session:/${otherId}`]),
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
        profileDirectory,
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
      await assert.rejects(readdir(path.join(profileDirectory, "sessions")), { code: "ENOENT" });
      await assert.rejects(stat(path.join(profileDirectory, "auth.json")), { code: "ENOENT" });
      await runtime.withInstallation(signal, () => runtime.uninstall());
      assert.equal(await runtime.installed(), false);
    }
  },
);
