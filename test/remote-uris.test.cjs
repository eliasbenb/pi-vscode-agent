const assert = require("node:assert/strict");
const { test } = require("node:test");
const { remoteTransport, translateRemoteUris } = require("#/host/remote-uris");

const request = (method, params) => ({ jsonrpc: "2.0", id: 1, method, params });

test("a remote window's vscode-remote folders become file URIs wherever Pi uses them as paths", () => {
  const mine = "vscode-remote://wsl%2Bubuntu/home/me/My%20Project";
  const file = "file:///home/me/My%20Project";
  // A remote extension can't tell its window's authority, so any authority means this machine.
  const container = "vscode-remote://dev-container%2B7b22/home/me/project";
  assert.deepEqual(
    translateRemoteUris(request("createSession", { channel: "c", workingDirectories: [mine, container, file] })).params
      .workingDirectories,
    [file, "file:///home/me/project", file],
  );
  for (const method of ["resolveSessionConfig", "sessionConfigCompletions"])
    assert.equal(translateRemoteUris(request(method, { workingDirectory: mine })).params.workingDirectory, file);
  assert.equal(translateRemoteUris(request("createTerminal", { cwd: mine })).params.cwd, file);
});

test("nothing is refused, and messages without remote URIs are left as they are", () => {
  for (const message of [
    request("createSession", { channel: "c" }),
    request("createSession", { channel: "c", workingDirectories: [] }),
    request("resolveSessionConfig", {}),
    request("listSessions", { channel: "ahp-root://" }),
    request("initialize", { clientId: "x" }),
    request("createSession", {
      channel: "c",
      workingDirectories: ["vscode-remote:///no/authority", "agent-host://x/y"],
    }),
    { jsonrpc: "2.0", id: 2, result: {} },
    "not a message",
  ])
    assert.deepEqual(translateRemoteUris(message), message);
});

test("a remote window's vscode-remote attachments become host file URIs; others are left alone", () => {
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
  const received = [];
  const transport = remoteTransport({
    send() {},
    close() {},
    onClose() {},
    onMessage: (handler) => (transport.deliver = handler),
  });
  transport.onMessage((message) => received.push(message));
  for (const type of ["chat/turnStarted", "chat/pendingMessageSet"])
    transport.deliver({
      jsonrpc: "2.0",
      method: "dispatchAction",
      params: { channel: "c", action: { type, message: { text: "hi", attachments } } },
    });
  for (const { params } of received) {
    assert.deepEqual(
      params.action.message.attachments.map(({ uri }) => uri),
      [
        "file:///home/me/My%20Project/README.md",
        "file:///home/me/a.ts",
        "file:///home/me/other.ts",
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

  const draft = {
    method: "dispatchAction",
    params: { action: { type: "chat/draftChanged", message: { attachments } } },
  };
  assert.deepEqual(translateRemoteUris(draft), draft);
});
