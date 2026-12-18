const assert = require("node:assert/strict");
const { mkdir, mkdtemp, readdir, rm, writeFile } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { ManagedNode, MANAGED_NODE_VERSION } = require("#/host/managed-node");
const { Runtime } = require("#/host/runtime");

async function storage(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-node-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const supported = Boolean(ManagedNode.forHost(os.tmpdir()));

/** A stand-in for Node.js `version` that answers the extension's probe with its own path. */
const fakeNode = (version) => `#!/bin/sh\nprintf 'v${version}\\n%s' "$0"\n`;

function onlyOnPath(t, ...dirs) {
  const oldPath = process.env.PATH;
  process.env.PATH = dirs.join(path.delimiter);
  t.after(() => {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
  });
}

test(
  "a bad Node archive is rejected before extraction and does not leave an install",
  { skip: !supported },
  async (t) => {
    const root = await storage(t);
    const managed = ManagedNode.forHost(root);
    const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
      assert.equal(new URL(url).origin, "https://nodejs.org");
      assert.match(url, new RegExp(`/dist/v${MANAGED_NODE_VERSION.replaceAll(".", "\\.")}/node-v`));
      assert.equal(options.redirect, "error");
      return new Response("not the pinned archive");
    });
    await assert.rejects(managed.install(AbortSignal.timeout(5000)), /checksum verification/);
    assert.equal(fetch.mock.callCount(), 1);
    assert.deepEqual(await readdir(root), []);
  },
);

test("cancelling the Node download cleans up staging", { skip: !supported }, async (t) => {
  const root = await storage(t);
  const managed = ManagedNode.forHost(root);
  const requesting = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", (_url, { signal }) => {
    requesting.resolve();
    return new Promise((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const controller = new AbortController();
  const install = managed.install(controller.signal);
  const cancellation = assert.rejects(install, /cancelled in test/);
  const reason = new Error("cancelled in test");
  await Promise.race([requesting.promise, install]);
  controller.abort(reason);
  await cancellation;
  assert.deepEqual(await readdir(root), []);
});

test(
  "system Node is preferred when suitable; Node without npm does not block the private installer",
  {
    skip: !supported || process.platform === "win32",
  },
  async (t) => {
    const root = await storage(t);
    const bin = path.join(root, "system", "bin");
    const runtime = new Runtime(root);
    const version = AbortSignal.timeout(5000);
    const node = path.join(bin, "node");
    await mkdir(bin, { recursive: true });
    await writeFile(node, fakeNode("24.0.0"), { mode: 0o700 });
    onlyOnPath(t, ".", bin);
    assert.deepEqual(await runtime.resolveNode(false, version), { node });
    assert.equal(await runtime.resolveNode(true, version), undefined);

    const managed = runtime.managedNode;
    const privateNode = path.join(managed.directory, "bin", "node");
    const privateNpm = path.join(managed.directory, "lib", "node_modules", "npm", "bin", "npm-cli.js");
    await mkdir(path.dirname(privateNode), { recursive: true });
    await mkdir(path.dirname(privateNpm), { recursive: true });
    await writeFile(privateNode, fakeNode(MANAGED_NODE_VERSION), { mode: 0o700 });
    await writeFile(privateNpm, "");
    const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("a cached runtime needs no download"));
    assert.deepEqual(await runtime.resolveNode(true, version), { node: privateNode, npm: privateNpm });
    assert.deepEqual(await managed.install(version), { node: privateNode, npm: privateNpm });
    assert.equal(fetch.mock.callCount(), 0);

    const npm = path.join(bin, "node_modules", "npm", "bin", "npm-cli.js");
    await mkdir(path.dirname(npm), { recursive: true });
    await writeFile(npm, "");
    assert.deepEqual(await runtime.resolveNode(true, version), { node, npm });
    await mkdir(path.join(root, "profile"));
    await runtime.uninstall();
    assert.deepEqual((await readdir(root)).sort(), ["profile", "system"]);
  },
);

test(
  "a version manager's shim resolves to the Node.js it runs, with that Node.js's npm",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = await storage(t);
    const real = path.join(root, "installs", "node", "26.0.0", "bin", "node");
    const npm = path.join(root, "installs", "node", "26.0.0", "lib", "node_modules", "npm", "bin", "npm-cli.js");
    const shims = path.join(root, "shims");
    await mkdir(path.dirname(npm), { recursive: true });
    await mkdir(path.dirname(real), { recursive: true });
    await mkdir(shims);
    await writeFile(real, fakeNode("26.0.0"), { mode: 0o700 });
    await writeFile(npm, "");
    await writeFile(path.join(shims, "node"), `#!/bin/sh\nexec ${JSON.stringify(real)} "$@"\n`, { mode: 0o700 });
    onlyOnPath(t, shims);
    const runtime = new Runtime(root);
    assert.deepEqual(await runtime.resolveNode(true, AbortSignal.timeout(5000)), { node: real, npm });
  },
);
