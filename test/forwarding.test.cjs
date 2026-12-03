const assert = require("node:assert/strict");
const { test } = require("node:test");
const { checkPrivateForwarding, directEndpoint, resolveForwardedEndpoint } = require("#/connection/forwarding");

const { DEFAULT_PORT } = require("#/common");
const { contributes } = require("#/package.json");

const signal = () => new AbortController().signal;

test("provide a Ports label for the default port and detected managed host processes", () => {
  const attributes = contributes.configurationDefaults["remote.portsAttributes"];
  const label = "Pi VS Code Agent (AHP)";
  assert.equal(attributes[DEFAULT_PORT].label, label);
  const processMatcher = new RegExp(Object.keys(attributes).find((key) => key !== String(DEFAULT_PORT)));
  assert.equal(
    processMatcher.test(
      "node /tmp/eliasbenb.pi-vscode-agent/runtime-0.6.4-1.7.0/node_modules/pi-ahp/dist/bin/cli.js --port 31547",
    ),
    true,
  );
  assert.equal(
    processMatcher.test(
      'node "C:\\Pi Storage\\eliasbenb.pi-vscode-agent\\runtime-0.6.4-1.7.0\\node_modules\\pi-ahp\\dist\\bin\\cli.js" --port 31547',
    ),
    true,
  );
  assert.equal(processMatcher.test("node /other-project/node_modules/pi-ahp/dist/bin/cli.js --port 31547"), false);
});

test("local and manual connections use a direct loopback address", () => {
  assert.deepEqual(directEndpoint(31415, "direct"), {
    address: "127.0.0.1:31415",
    port: 31415,
    method: "direct",
  });
  assert.deepEqual(directEndpoint(31547, "manual"), {
    address: "127.0.0.1:31547",
    port: 31547,
    method: "manual",
  });
});

test("use the resolved editor port, not the workspace port", async () => {
  const result = await resolveForwardedEndpoint(
    31415,
    async (requested) => {
      assert.equal(requested, "http://0.0.0.0:31415/");
      return "http://localhost:42180/";
    },
    signal(),
  );
  assert.deepEqual(result, { address: "localhost:42180", port: 42180, method: "vscode" });
});

test("accept a real same-port tunnel", async () => {
  const result = await resolveForwardedEndpoint(31415, async () => "http://127.0.0.1:31415", signal());
  assert.deepEqual(result, { address: "127.0.0.1:31415", port: 31415, method: "vscode" });
});

test("do not register unresolved, public, or HTTP proxy addresses", async () => {
  for (const result of [
    "http://0.0.0.0:31415/",
    "http://localhost:31415/agent",
    "http://localhost:31415/?x=1",
    "http://user:pw@localhost:31415/",
    "https://localhost:31415/",
    "https://example.test/",
    "http://192.168.0.1:31415/",
    "http://127.0.0.1:65536/",
  ]) {
    assert.equal(await resolveForwardedEndpoint(31415, async () => result, signal()), undefined, result);
  }
  assert.equal(
    await resolveForwardedEndpoint(
      31415,
      async () => {
        throw new Error("resolver failed");
      },
      signal(),
    ),
    undefined,
  );
});

test("stop waiting when the editor is shutting down", async () => {
  const controller = new AbortController();
  const pending = resolveForwardedEndpoint(31415, () => new Promise(() => {}), controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

test("refuse forwarding if VS Code is configured to bind beyond localhost", () => {
  checkPrivateForwarding(undefined);
  checkPrivateForwarding("localhost");
  assert.throws(() => checkPrivateForwarding("allInterfaces"), /requires private port forwarding/);
});
