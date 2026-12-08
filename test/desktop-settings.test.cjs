const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { test } = require("node:test");
const { parse } = require("jsonc-parser");
const { HOSTS_KEY, SYNC_KEY, ENABLED_KEY } = require("#/connection/registration");
const { AGENTS_HOSTS_KEY } = require("#/connection/agents-window");
const { RegistrationConflict } = require("#/connection/registration-plan");

const userHost = { name: "User", address: "example.test:4040", note: "keep me" };
const host = (name, port) => ({ name, address: `127.0.0.1:${port}`, connectionToken: name.repeat(3) });

async function desktop(t, defaultProfile = false) {
  const root = await fs.mkdtemp(path.join(tmpdir(), "pi-desktop-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  class Uri {
    scheme = "vscode-userdata";
    constructor(path) {
      this.path = path;
    }
    toString() {
      return this.path;
    }
    static parse(value) {
      return new Uri(value);
    }
    static joinPath(uri, ...parts) {
      return new Uri(path.join(uri.path, ...parts));
    }
  }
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
  const app = new Uri(path.join(root, "settings.json"));
  const user = defaultProfile ? app : new Uri(path.join(root, "profiles", "test", "settings.json"));
  await fs.mkdir(path.dirname(user.path), { recursive: true });
  await fs.writeFile(app.path, '{\n  // App-wide sync settings\n  "settingsSync.ignoredSettings": ["untouched"],\n}\n');
  const reset = async (list = [userHost]) =>
    fs.writeFile(
      user.path,
      `{\n // Keep my comment\n "${HOSTS_KEY}": ${JSON.stringify(list)},\n "editor.tabSize": 3,\n${defaultProfile ? ` "${SYNC_KEY}": ["untouched"],\n` : ""}}\n`,
    );
  await reset();
  const view = {};
  const override = {};
  let dirty = false;
  const vscode = {
    Uri,
    FileSystemError,
    Range: class {
      constructor(start, end) {
        Object.assign(this, { start, end });
      }
    },
    WorkspaceEdit: class {
      edits = [];
      replace(uri, range, content) {
        this.edits.push({ uri, range, content });
      }
    },
    env: { remoteName: "wsl" },
    window: {},
    commands: {
      async executeCommand(command) {
        vscode.window.activeTextEditor = { document: { uri: command.includes("Application") ? app : user } };
      },
    },
    workspace: {
      isTrusted: true,
      fs: {
        readFile: unwrap((uri) => fs.readFile(uri.path)),
        writeFile: unwrap((uri, data) => fs.writeFile(uri.path, data)),
        createDirectory: unwrap((uri) => fs.mkdir(uri.path, { recursive: true })),
        rename: unwrap((from, to) => fs.rename(from.path, to.path)),
        readDirectory: unwrap(async (uri) => (await fs.readdir(uri.path)).map((name) => [name, 1])),
        stat: unwrap(async (uri) => ({ mtime: (await fs.stat(uri.path)).mtimeMs })),
        delete: unwrap(async (uri, options) => {
          if (options?.recursive) return fs.rm(uri.path, { recursive: true });
          if ((await fs.stat(uri.path)).isDirectory()) return fs.rmdir(uri.path);
          await fs.unlink(uri.path);
        }),
      },
      getConfiguration: () => ({
        inspect: (key) => ({ defaultValue: key === ENABLED_KEY ? true : [] }),
        get: (key) => override[key] ?? view[key] ?? (key === ENABLED_KEY ? true : key === HOSTS_KEY ? [] : undefined),
      }),
      async openTextDocument(uri) {
        let text = await fs.readFile(uri.path, "utf8");
        const document = {
          isDirty: dirty,
          version: 1,
          getText: () => text,
          positionAt: (offset) => offset,
          change: (content) => {
            text = content;
          },
          async save() {
            await fs.writeFile(uri.path, text);
            Object.assign(view, parse(text));
            return true;
          },
        };
        docs.set(uri.path, document);
        return document;
      },
      async applyEdit({ edits }) {
        for (const { uri, range, content } of [...edits].reverse()) {
          const doc = docs.get(uri.path);
          const text = doc.getText();
          doc.change(text.slice(0, range.start) + content + text.slice(range.end));
        }
        return true;
      },
    },
  };
  const docs = new Map();
  Object.assign(view, parse(await fs.readFile(user.path, "utf8")));
  const load = Module._load;
  const hook = t.mock.method(Module, "_load", function (id, ...args) {
    return id === "vscode" ? vscode : Reflect.apply(load, this, [id, ...args]);
  });
  const module = require.resolve("#/vscode/settings");
  delete require.cache[module];
  const { DesktopSettings } = require(module);
  hook.mock.restore();
  const persist = new Map();
  const state = { get: (key) => persist.get(key), update: async (key, value) => persist.set(key, value) };
  await DesktopSettings.open(state, true);
  const settings = () => DesktopSettings.open(state, false);
  return {
    settings,
    root,
    app,
    user,
    reset: async (list) => {
      await reset(list);
      view[HOSTS_KEY] = list;
    },
    override,
    dirty: () => {
      dirty = true;
    },
    list: async () => parse(await fs.readFile(user.path, "utf8"))[HOSTS_KEY] ?? [],
  };
}
const signal = () => AbortSignal.timeout(6000);

test("desktop settings serialize distinct windows and retain a shared host until the last registration leaves", async (t) => {
  const d = await desktop(t);
  const [a, b, secondA] = await Promise.all([d.settings(), d.settings(), d.settings()]);
  const one = host("project-a", 9001);
  const two = host("project-b", 9002);
  await Promise.all([
    a.register(one, signal()),
    b.register(two, signal()),
    secondA.register(one, signal()),
    b.excludeFromSync(AGENTS_HOSTS_KEY, signal()),
  ]);
  const combined = await d.list();
  assert.equal(combined.length, 3);
  assert.deepEqual(combined[0], userHost);
  assert(combined.some((entry) => entry.name === one.name));
  assert(combined.some((entry) => entry.name === two.name));
  const userText = await fs.readFile(d.user.path, "utf8");
  assert.match(userText, /Keep my comment/);
  assert.equal(parse(userText)["editor.tabSize"], 3);
  const sync = parse(await fs.readFile(d.app.path, "utf8"))[SYNC_KEY];
  assert.deepEqual(new Set(sync), new Set(["untouched", HOSTS_KEY, AGENTS_HOSTS_KEY]));
  await a.remove();
  assert.equal((await d.list()).length, 3);
  await Promise.all([b.remove(), secondA.remove()]);
  assert.deepEqual(await d.list(), [userHost]);
});

test("first registration in the default profile writes both arrays into one Settings document", async (t) => {
  const d = await desktop(t, true);
  const settings = await d.settings();
  const project = host("api", 9001);
  await settings.register(project, signal());
  const combined = parse(await fs.readFile(d.user.path, "utf8"));
  assert.deepEqual(combined[HOSTS_KEY], [userHost, project]);
  assert.deepEqual(combined[SYNC_KEY], ["untouched", HOSTS_KEY]);
  await settings.remove();
  assert.deepEqual(await d.list(), [userHost]);
});

test("short project labels gain a suffix only when needed and are reused across windows", async (t) => {
  const d = await desktop(t);
  const [a, b, sameB, c] = await Promise.all(Array.from({ length: 4 }, () => d.settings()));
  const first = host("api", 9001);
  const second = { ...host("api", 9002), connectionToken: "second-token" };
  assert.equal((await a.register(first, signal())).name, "api");
  assert.equal((await b.register(second, signal())).name, "api (2)");
  await a.remove();
  // The shorter label is available again, but a joined host keeps its current label.
  assert.equal((await sameB.register(second, signal())).name, "api (2)");
  await b.remove();
  assert.deepEqual(await d.list(), [userHost, { ...second, name: "api (2)" }]);
  assert.equal((await c.register(host("user", 9003), signal())).name, "user (2)");
  await Promise.all([sameB.remove(), c.remove()]);
  assert.deepEqual(await d.list(), [userHost]);
});

test("registration and lock expiry use the desktop clock, not the remote extension host's clock", async (t) => {
  const d = await desktop(t);
  const [a, b] = await Promise.all([d.settings(), d.settings()]);
  const existing = host("app", 9001);
  await a.register(existing, signal());
  const staleLock = path.join(d.root, ".pi-vscode-agent", "settings.lock");
  await fs.mkdir(staleLock);
  const claim = path.join(staleLock, "claim-aabb");
  await fs.writeFile(claim, "");
  await fs.utimes(claim, 1, 1);
  const actual = Date.now;
  t.mock.method(Date, "now", () => actual() + 60 * 60 * 1000);
  const next = host("docs", 9002);
  await b.register(next, signal());
  assert.deepEqual(await d.list(), [userHost, existing, next]);
  await Promise.all([a.remove(), b.remove()]);
});

test("discard crashed registrations, preserve user edits and never take over a conflicting endpoint", async (t) => {
  const d = await desktop(t);
  const dead = await d.settings();
  await dead.register(host("crashed", 9001), signal());
  const ledger = path.join(d.root, ".pi-vscode-agent");
  const [directory] = await fs.readdir(ledger);
  const [owner] = await fs.readdir(path.join(ledger, directory));
  await fs.utimes(path.join(ledger, directory, owner), 1, 1);
  const live = await d.settings();
  const project = host("live", 9001);
  await live.register(project, signal());
  assert.deepEqual(await d.list(), [userHost, project]);
  const edited = { ...project, name: "Edited by user" };
  await d.reset([userHost, edited]);
  assert.equal(await live.remove(), true);
  const second = await d.settings();
  const another = host("another", 9001);
  const conflict = await second.register(another, signal()).then(
    () => undefined,
    (error) => error,
  );
  assert(conflict instanceof RegistrationConflict);
  assert.deepEqual(await d.list(), [userHost, edited]);
  // Only after the person agrees does the entry go, and nothing else with it.
  await second.register(another, signal(), new Set(conflict.entries.map(({ key }) => key)));
  assert.deepEqual(await d.list(), [userHost, another]);
});

test("cleanup will not guess which of two identical entries is user-owned", async (t) => {
  const d = await desktop(t);
  const settings = await d.settings();
  const entry = host("project", 9001);
  await settings.register(entry, signal());
  await d.reset([userHost, entry, entry]);
  assert.equal(await settings.remove(), true);
  assert.deepEqual(await d.list(), [userHost, entry, entry]);
});

test("a workspace or remote effective host list blocks registration without writing the token", async (t) => {
  const d = await desktop(t);
  d.override[HOSTS_KEY] = [host("override", 9009)];
  const settings = await d.settings();
  await assert.rejects(settings.register(host("project", 9001), signal()), /overridden by Remote Settings/);
  assert.deepEqual(await d.list(), [userHost]);
  assert.deepEqual(parse(await fs.readFile(d.app.path, "utf8"))[SYNC_KEY], ["untouched"]);
});

test("settings changes refuse to overwrite unsaved User Settings", async (t) => {
  const d = await desktop(t);
  d.dirty();
  const a = await d.settings();
  await assert.rejects(a.register(host("project", 9001), signal()), /unsaved edits/);
  assert.deepEqual(await d.list(), [userHost]);
});
