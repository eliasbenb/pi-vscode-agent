const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { tmpdir } = require("node:os");
const { pathToFileURL } = require("node:url");
const { test } = require("node:test");
const { PROJECT_HOST_ROUTING } = require("#/ahp/protocol");
const { projectGuard } = require("#/host/guard");

async function project(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "pi-guard-")));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function connection(guard) {
  const sent = [];
  let onMessage;
  let closed = false;
  const socket = guard.wrap({
    send: (message) => sent.push(message),
    close: () => {
      closed = true;
    },
    onMessage: (handler) => {
      onMessage = handler;
    },
    onClose: () => {},
  });
  const received = [];
  socket.onMessage((message) => received.push(message));
  return {
    received,
    sent,
    socket,
    request: (method, params) => onMessage({ jsonrpc: "2.0", id: 1, method, params }),
    notify: (method, params) => onMessage({ jsonrpc: "2.0", method, params }),
    closed: () => closed,
  };
}

const initialize = (connection, name, clientId = "client-1") =>
  connection.request("initialize", { clientId, clientInfo: { name } });

test("the native Chat picker uses its selected host when no folder is sent; explicit conflicts are rejected", async (t) => {
  const root = await project(t);
  const cwd = pathToFileURL(root).href;
  const guard = projectGuard(root, true, () => true);
  const editor = connection(guard);
  initialize(editor, "vscode-editor-window");
  for (const workingDirectories of [undefined, [], [cwd]]) {
    editor.request("createSession", { workingDirectories });
    assert.deepEqual(editor.received.at(-1).params.workingDirectories, [cwd]);
  }
  for (const workingDirectories of [null, [cwd, cwd], [pathToFileURL(path.dirname(root)).href], [cwd + "?other=true"]])
    editor.request("createSession", { workingDirectories });
  editor.request("createTerminal", { cwd }); // Session routing doesn't grant new terminal permissions.
  assert.equal(editor.received.length, 4);
  assert.equal(editor.sent.length, 5);
  assert(editor.sent.every(({ error }) => error.code === -32602));

  const resumed = connection(guard);
  resumed.request("reconnect", { clientId: "client-1" });
  resumed.request("createSession", {});
  assert.deepEqual(resumed.received.at(-1).params.workingDirectories, [cwd]);
});

test("a reconnect before initialize prompts VS Code to send a fresh handshake", async (t) => {
  const root = await project(t);
  const guard = projectGuard(root, true, () => true);
  const editor = connection(guard);
  editor.request("reconnect", { clientId: "client-1", lastSeenServerSeq: 0, subscriptions: ["ahp-root://"] });
  assert.equal(editor.sent[0]?.error.code, -32008); // AHP NotFound triggers VS Code's initialize fallback.
  assert.deepEqual(editor.received, []);

  initialize(editor, "vscode-editor-window");
  editor.request("createSession", {});
  assert.deepEqual(editor.received.at(-1).params.workingDirectories, [pathToFileURL(root).href]);
});

test("non-picker clients can reconnect but still cannot omit the project directory", async (t) => {
  const root = await project(t);
  const guard = projectGuard(root, true, () => true);
  initialize(connection(guard), "other-client");
  const resumed = connection(guard);
  resumed.request("reconnect", { clientId: "client-1" });
  resumed.request("createSession", {});
  assert.deepEqual(
    resumed.received.map(({ method }) => method),
    ["reconnect"],
  );
  assert.equal(resumed.sent.length, 1);
  assert.match(resumed.sent[0].error.message, /outside this host's project/);
});

test("Agents uses the selected host and verifies any explicit folder", async (t) => {
  const root = await project(t);
  const dir = path.join(root, "actual project");
  const alias = path.join(root, "alias");
  await fs.mkdir(dir);
  await fs.symlink(dir, alias, process.platform === "win32" ? "junction" : "dir");
  const cwd = pathToFileURL(dir).href;
  const guard = projectGuard(dir, true, () => true);
  const agents = connection(guard);
  initialize(agents, "vscode-agents-window");
  for (const workingDirectories of [[cwd, cwd], [pathToFileURL(root).href], [cwd + "?other=true"]]) {
    agents.request("createSession", { workingDirectories });
  }
  assert.equal(agents.sent.length, 3);
  agents.request("createSession", { workingDirectories: [pathToFileURL(alias).href] });
  agents.request("createSession", {});
  assert.deepEqual(agents.received[1].params.workingDirectories, [cwd]);
  assert.deepEqual(agents.received[2].params.workingDirectories, [cwd]);
  agents.socket.send({
    jsonrpc: "2.0",
    id: 1,
    result: { protocolVersion: "1.1.0", defaultDirectory: cwd, _meta: { existing: true } },
  });
  assert.deepEqual(agents.sent.at(-1).result._meta, { existing: true, [PROJECT_HOST_ROUTING]: true });
  const reconnect = connection(guard);
  reconnect.request("reconnect", { clientId: "client-1" });
  reconnect.request("createSession", { workingDirectories: [cwd] });
  assert.equal(reconnect.received.at(-1).method, "createSession");
});

test("an explicit remote URI for the selected project resolves to the host's root", async (t) => {
  const parent = await project(t);
  const root = path.join(parent, "my project");
  await fs.mkdir(root);
  const cwd = pathToFileURL(root).href;
  const remoteUri = (fileUri, authority = "dev-container%2Babc") =>
    fileUri.replace("file://", `vscode-remote://${authority}`);
  const same = remoteUri(cwd);
  const conflicts = [remoteUri(cwd, "dev-container%2Bxyz"), remoteUri(pathToFileURL(parent).href), same + "?x=1"];
  const guard = projectGuard(root, true, () => true, "dev-container+abc");
  for (const name of ["vscode-editor-window", "vscode-agents-window"]) {
    const client = connection(guard);
    initialize(client, name);
    client.request("createSession", { workingDirectories: [same] });
    assert.deepEqual(client.received.at(-1).params.workingDirectories, [cwd]);
    client.request("createSession", { workingDirectories: [same, same] });
    assert.equal(client.sent.at(-1)?.error.code, -32602);
    for (const workingDirectory of conflicts)
      client.request("createSession", { workingDirectories: [workingDirectory] });
    for (const method of ["resolveSessionConfig", "sessionConfigCompletions"]) {
      client.request(method, { workingDirectory: same });
      assert.equal(client.received.at(-1).params.workingDirectory, cwd);
      for (const workingDirectory of conflicts) client.request(method, { workingDirectory });
    }
    assert.equal(client.received.length, 4);
    assert.equal(client.sent.length, 10);
    assert(client.sent.every(({ error }) => error.code === -32602));
  }
});

test("expired lease and replacement of a path fail closed even on existing connections", async (t) => {
  const root = await project(t);
  const dir = path.join(root, "project");
  await fs.mkdir(dir);
  let active = true;
  const guard = projectGuard(dir, false, () => active);
  const editor = connection(guard);
  initialize(editor, "vscode-editor-window");
  active = false;
  editor.request("ping", {});
  active = true;
  await fs.rename(dir, path.join(root, "old"));
  await fs.mkdir(dir);
  editor.request("createSession", { workingDirectories: [pathToFileURL(dir).href] });
  editor.notify("dispatchAction", {});
  assert.equal(editor.closed(), true);
  assert.equal(editor.received.length, 1);
  assert.equal(editor.sent.length, 2);
  assert.equal(guard.alive(), false);
});

test("only same-project saved sessions are listed and eligible for hydration", async (t) => {
  const root = await project(t);
  const own = pathToFileURL(root).href;
  const foreign = pathToFileURL(path.dirname(root)).href;
  const catalogue = {
    findSessionFile: async (id) => id,
    list: async (_limit, cursor) =>
      cursor === undefined
        ? { items: [{ workingDirectories: [foreign] }], nextCursor: "page2" }
        : { items: [{ workingDirectories: [own] }] },
  };
  projectGuard(root, false, () => true).scopeCatalogue(catalogue, (id) => (id === "mine" ? root : path.dirname(root)));
  assert.equal(await catalogue.findSessionFile("mine"), "mine");
  assert.equal(await catalogue.findSessionFile("shared-profile-neighbor"), undefined);
  assert.deepEqual(await catalogue.list(), { items: [{ workingDirectories: [own] }] });
});

test("this window's vscode-remote attachments become host file URIs; others are left alone", async (t) => {
  const root = await project(t);
  const guard = projectGuard(root, true, () => true, "wsl+ubuntu");
  const editor = connection(guard);
  initialize(editor, "vscode-editor-window");
  const resource = (uri, extra = {}) => ({ type: "resource", label: "f", uri, ...extra });
  const attachments = [
    resource("vscode-remote://wsl%2Bubuntu/home/me/My%20Project/README.md"),
    resource("vscode-remote://wsl%2BUbuntu/home/me/a.ts", { selection: { range: { start: { line: 1 } } } }),
    resource("vscode-remote://wsl%2Bdebian/home/me/other.ts"),
    resource("vscode-remote://wsl%2Bubuntu/home/me/q.ts?x=1"),
    resource("vscode-remote://wsl%2Bubuntu"),
    resource("file:///already/a/path.ts"),
    resource("agent-host://wsl/x"),
    { type: "simple", label: "s", uri: "vscode-remote://wsl%2Bubuntu/home/me/not-a-resource" },
  ];
  for (const type of ["chat/turnStarted", "chat/pendingMessageSet"])
    editor.notify("dispatchAction", { channel: "c", action: { type, message: { text: "hi", attachments } } });
  const [started, pending] = editor.received.slice(1);
  for (const { params } of [started, pending]) {
    assert.deepEqual(
      params.action.message.attachments.map(({ uri }) => uri),
      [
        "file:///home/me/My%20Project/README.md",
        "file:///home/me/a.ts",
        "vscode-remote://wsl%2Bdebian/home/me/other.ts",
        "vscode-remote://wsl%2Bubuntu/home/me/q.ts?x=1",
        "vscode-remote://wsl%2Bubuntu",
        "file:///already/a/path.ts",
        "agent-host://wsl/x",
        "vscode-remote://wsl%2Bubuntu/home/me/not-a-resource",
      ],
    );
    assert.deepEqual(params.action.message.attachments[1].selection, attachments[1].selection);
    assert.equal(params.action.message.text, "hi");
  }
  assert.equal(attachments[0].uri.startsWith("vscode-remote:"), true, "the original message isn't mutated");

  // Drafts and other actions pass through untouched, and so does everything without a known authority.
  editor.notify("dispatchAction", { channel: "c", action: { type: "chat/draftChanged", message: { attachments } } });
  assert.equal(editor.received.at(-1).params.action.message.attachments, attachments);
  const local = connection(projectGuard(root, false, () => true));
  local.notify("dispatchAction", { action: { type: "chat/turnStarted", message: { attachments } } });
  assert.equal(local.received.at(-1).params.action.message.attachments, attachments);
});
