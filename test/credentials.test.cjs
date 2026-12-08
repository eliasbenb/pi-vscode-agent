const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { connectBroker, serveBroker } = require("#/host/broker");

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
  const intruder = await connectBroker(
    { ...broker.endpoint, secret: "x".repeat(43) },
    source("{}"),
    AbortSignal.timeout(5000),
  );
  await intruder.closed;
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

async function desktop(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-credentials-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  class FileSystemError extends Error {
    constructor(error) {
      super(error.message);
      this.code = error.code === "ENOENT" ? "FileNotFound" : error.code;
    }
  }
  const unwrap =
    (f) =>
    async (...args) => {
      try {
        return await f(...args);
      } catch (error) {
        throw new FileSystemError(error);
      }
    };
  const uri = (fsPath) => ({ path: fsPath, toString: () => fsPath });
  const vscode = {
    FileSystemError,
    Uri: { joinPath: (base, ...parts) => uri(path.join(base.path, ...parts)) },
    workspace: {
      fs: {
        readFile: unwrap((target) => fs.readFile(target.path)),
        writeFile: unwrap((target, data) => fs.writeFile(target.path, data)),
        createDirectory: unwrap((target) => fs.mkdir(target.path, { recursive: true })),
        rename: unwrap((from, to) => fs.rename(from.path, to.path)),
        readDirectory: unwrap(async (target) => (await fs.readdir(target.path)).map((name) => [name, 1])),
        stat: unwrap(async (target) => ({ mtime: (await fs.stat(target.path)).mtimeMs })),
        delete: unwrap(async (target, options) => {
          if (options?.recursive) return fs.rm(target.path, { recursive: true });
          if ((await fs.stat(target.path)).isDirectory()) return fs.rmdir(target.path);
          await fs.unlink(target.path);
        }),
      },
    },
  };
  const load = Module._load;
  const hook = t.mock.method(Module, "_load", function (id, ...args) {
    return id === "vscode" ? vscode : Reflect.apply(load, this, [id, ...args]);
  });
  for (const id of ["#/vscode/managed-profile", "#/vscode/desktop-lock"]) delete require.cache[require.resolve(id)];
  const { ManagedProfile } = require("#/vscode/managed-profile");
  hook.mock.restore();
  // One secret store, seen by each window after a delay, as VS Code propagates it between windows.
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
  return {
    root,
    window: (lag = 0) => new ManagedProfile(windowSecrets(lag), uri(path.join(root, ".pi-vscode-agent"))),
  };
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
  assert.deepEqual(await profile.files(), {});
  await fs.mkdir(profile.folder.path, { recursive: true });
  await fs.writeFile(path.join(profile.folder.path, "models.json"), "{}");
  assert.deepEqual(await profile.files(), { "models.json": "{}" });
});
