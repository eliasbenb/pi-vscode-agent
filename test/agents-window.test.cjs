const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { test } = require("node:test");
const { agentsConnectionUrl, AGENTS_HOSTS_KEY } = require("#/connection/agents-window");
const { HOSTS_KEY } = require("#/connection/registration");
const manifest = require("#/package.json");

const connectionToken = randomBytes(32).toString("base64url");
const host = { name: "pi-vscode-agent", address: "127.0.0.1:42189", connectionToken };

test("Agents handoff uses the editor-side address and VS Code's tkn parameter", () => {
  for (const address of [host.address, "localhost:42189", "[::1]:42189"]) {
    const url = new URL(agentsConnectionUrl({ ...host, address }));
    assert.equal(url.protocol, "ws:");
    assert.equal(url.host, address);
    assert.deepEqual([...url.searchParams], [["tkn", connectionToken]]);
    assert.equal(url.username, "");
    assert.equal(url.password, "");
  }
});

test("never copy a token to a non-loopback or user-controlled URL", () => {
  for (const address of [
    "0.0.0.0:31415",
    "10.0.0.1:31415",
    "example.test:31415",
    "localhost:65536",
    "localhost:42189@example.test",
    "localhost:42189/?tkn=other",
  ]) {
    assert.throws(() => agentsConnectionUrl({ ...host, address }), /private loopback address/);
  }
  assert.throws(() => agentsConnectionUrl({ ...host, connectionToken: "bad" }), /valid connection token/);
});

test("the standard extension stays a workspace extension with no proposed API", () => {
  assert.deepEqual(manifest.extensionKind, ["workspace"]);
  assert.equal(manifest.capabilities.agentsWindow.supported, false); // Agents connects natively rather than activating the extension.
  assert.equal(manifest.enabledApiProposals, undefined);
  assert.notEqual(HOSTS_KEY, AGENTS_HOSTS_KEY);
  assert(manifest.contributes.commands.some(({ command }) => command === "piAgent.agentsWindow"));
});
