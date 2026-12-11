const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createServer } = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { BROKER_FILE, connectBroker, runtimeCredentials, serveBroker } = require("#/host/credentials/broker");
const { fakeVscode, requireWithVscode, Uri } = require("#/test/fixtures/vscode.cjs");

function source(initial) {
  let text = initial;
  const commits = [];
  return {
    commits,
    get text() {
      return text;
    },
    read: async () => text,
    lock: async () => ({
      text,
      commit: async (next) => {
        commits.push(next);
        if (next !== undefined) text = next;
      },
    }),
  };
}

test("the host reads and commits credentials through the window that holds the secret", async (t) => {
  const broker = await serveBroker();
  t.after(() => broker.close());
  const window = source('{"a":1}');
  const pending = broker.read();
  const connection = await connectBroker(broker.endpoint, window, AbortSignal.timeout(5000));
  t.after(() => connection.close());
  assert.equal(await pending, '{"a":1}', "a request made before any window attached waits for one");
  const held = await broker.lock();
  assert.equal(held.text, '{"a":1}');
  await held.commit('{"a":2}');
  assert.equal(window.text, '{"a":2}');
  const unchanged = await broker.lock();
  await unchanged.commit();
  assert.deepEqual(window.commits, ['{"a":2}', undefined]);
  await assert.rejects(held.commit('{"a":3}'), /expired/);
});

test("a wrong secret gets nothing, and a lost window releases its lock", async (t) => {
  const broker = await serveBroker();
  t.after(() => broker.close());
  await assert.rejects(
    connectBroker({ ...broker.endpoint, secret: "x".repeat(43) }, source("{}"), AbortSignal.timeout(5000)),
    /credential channel/,
  );
  await assert.rejects(broker.read(AbortSignal.timeout(300)), { name: "TimeoutError" });

  const window = source("{}");
  const connection = await connectBroker(broker.endpoint, window, AbortSignal.timeout(5000));
  const held = await broker.lock();
  connection.close();
  await connection.closed;
  await assert.rejects(held.commit('{"b":1}'), /disconnected/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(window.commits, [undefined]);
  assert.equal(window.text, "{}");
});

test("a window never serves credentials before verifying the broker", async (t) => {
  const impostor = createServer((socket) => {
    socket.once("data", () => socket.write(`${JSON.stringify({ id: 1, method: "read", params: {} })}\n`));
  });
  await new Promise((resolve) => impostor.listen(0, "127.0.0.1", resolve));
  t.after(() => impostor.close());
  let reads = 0;
  const window = {
    ...source("{}"),
    async read() {
      reads++;
      return "{}";
    },
  };
  await assert.rejects(
    connectBroker({ port: impostor.address().port, secret: "x".repeat(43) }, window, AbortSignal.timeout(1000)),
    /credential channel/,
  );
  assert.equal(reads, 0);
});

test("SDK runtimes share brokered reads and writes but cannot use stale or desktop capabilities", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-runtime-credentials-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const broker = await serveBroker();
  t.after(() => broker.close());
  const endpoint = path.join(directory, BROKER_FILE);
  await fs.writeFile(endpoint, JSON.stringify(broker.endpoint), { mode: 0o600 });
  const window = source('{"example":1}');
  const signal = AbortSignal.timeout(5000);
  const connection = await connectBroker(broker.endpoint, window, signal);
  t.after(() => connection.close());
  const runtime = runtimeCredentials(directory, broker.endpoint.runtime.id);
  const held = await runtime.lock(signal);
  assert.equal(held.text, '{"example":1}');
  await held.commit('{"example":2}');
  assert.equal(await runtime.read(signal), '{"example":2}');
  assert.deepEqual(window.commits, ['{"example":2}']);

  const fail = /managed credentials are unavailable/;
  await assert.rejects(runtimeCredentials(directory, "old-host").read(signal), fail);
  await fs.writeFile(
    endpoint,
    JSON.stringify({ ...broker.endpoint, runtime: { ...broker.endpoint.runtime, secret: broker.endpoint.secret } }),
  );
  await assert.rejects(runtime.read(signal), fail);
  await assert.rejects(
    connectBroker({ ...broker.endpoint, secret: broker.endpoint.runtime.secret }, window, signal),
    /credential channel/,
  );
});

test("a cancelled runtime releases a credential lease that the window grants late", { timeout: 5000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-runtime-credentials-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const broker = await serveBroker();
  t.after(() => broker.close());
  await fs.writeFile(path.join(directory, BROKER_FILE), JSON.stringify(broker.endpoint), { mode: 0o600 });
  const started = Promise.withResolvers();
  const grant = Promise.withResolvers();
  const released = Promise.withResolvers();
  const window = {
    read: async () => "{}",
    async lock() {
      started.resolve();
      await grant.promise;
      return { text: "{}", commit: async (next) => released.resolve(next) };
    },
  };
  const connection = await connectBroker(broker.endpoint, window, AbortSignal.timeout(1000));
  t.after(() => connection.close());
  const cancel = new AbortController();
  const pending = runtimeCredentials(directory, broker.endpoint.runtime.id).lock(cancel.signal);
  await started.promise;
  cancel.abort();
  await assert.rejects(pending, { name: "AbortError" });
  grant.resolve();
  assert.equal(await released.promise, undefined);
});

const { vscode } = fakeVscode(os.tmpdir());
const { ManagedProfile } = requireWithVscode(vscode, "#/vscode/managed-profile");

async function desktop(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-credentials-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  // One secret store, which each window sees after a delay, as VS Code propagates it between windows.
  let stored;
  let writtenAt = 0;
  const windowSecrets = (lag) => {
    let seen;
    return {
      get: async () => {
        if (seen !== stored && Date.now() - writtenAt > lag) seen = stored;
        return seen;
      },
      store: async (_key, value) => {
        stored = seen = value;
        writtenAt = Date.now();
      },
    };
  };
  return { window: (lag = 0) => new ManagedProfile(windowSecrets(lag), Uri.file(path.join(root, ".pi-vscode-agent"))) };
}

test("windows serialize credential changes and wait for each other's writes", async (t) => {
  const { window } = await desktop(t);
  const left = window();
  const right = window(300);
  const signal = AbortSignal.timeout(10_000);
  await fs.mkdir(left.folder.path, { recursive: true });
  await Promise.all([
    left.update((auth) => ({ ...auth, left: { type: "api_key", key: "l" } }), signal),
    right.update((auth) => ({ ...auth, right: { type: "api_key", key: "r" } }), signal),
  ]);
  assert.deepEqual(await left.providers(signal), ["left", "right"]);
  assert.deepEqual(await right.providers(signal), ["left", "right"]);

  const held = await left.lock(signal);
  let waited = false;
  const contender = right.lock(signal).then((next) => {
    waited = true;
    return next;
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(waited, false, "a second window waits for the lock");
  await held.commit(JSON.stringify({ refreshed: { type: "oauth", refresh: "r2", access: "a2", expires: 1 } }));
  const next = await contender;
  assert.deepEqual(Object.keys(JSON.parse(next.text)), ["refreshed"], "it sees the refreshed token, not a stale one");
  await next.commit();
  await assert.rejects(left.update(() => "not an object", signal));
});

test("the managed profile's settings and models are read from the desktop", async (t) => {
  const { window } = await desktop(t);
  const profile = window();
  assert.deepEqual(await profile.configFiles(), {});
  await fs.mkdir(profile.folder.path, { recursive: true });
  await fs.writeFile(path.join(profile.folder.path, "models.json"), "{}");
  assert.deepEqual(await profile.configFiles(), { "models.json": "{}" });
});
