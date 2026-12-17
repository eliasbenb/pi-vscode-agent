const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const lockfile = require("proper-lockfile");
const { syncProfile } = require("#/host/profile-sync");
const { fakeVscode, requireWithVscode, Uri } = require("#/test/fixtures/vscode.cjs");

const { vscode } = fakeVscode(os.tmpdir());
const { desktopProfile } = requireWithVscode(vscode, "#/vscode/desktop");

async function profiles(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-profile-sync-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const desktop = path.join(root, "desktop");
  const host = path.join(root, "host", "profile");
  await fs.mkdir(desktop, { recursive: true });
  const sync = (desktopFiles = desktopProfile(Uri.file(desktop), async () => {})) =>
    syncProfile(host, desktopFiles, AbortSignal.timeout(5000));
  return { root, desktop, host, sync };
}

async function write(directory, file, data) {
  const target = path.join(directory, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, data);
}
const read = (directory, file) => fs.readFile(path.join(directory, file), "utf8");
const missing = (directory, file) => assert.rejects(fs.lstat(path.join(directory, file)), { code: "ENOENT" });
const json = async (directory, file) => JSON.parse(await read(directory, file));

test("the first sync shares Pi's files both ways and leaves the host's own state alone", async (t) => {
  const { desktop, host, sync } = await profiles(t);
  const binary = Buffer.from([0, 255, 42]);
  await write(desktop, "skills/scout/SKILL.md", "Use the asset.");
  await write(desktop, "skills/scout/assets/input.bin", binary);
  await write(desktop, "auth.json", '{"desktop":{"type":"api_key","key":"d"}}');
  await write(desktop, "sessions/session.jsonl", "desktop history");
  await write(desktop, "extensions/deps/node_modules/example/index.js", "desktop dependency");
  await write(host, "settings.json", '{"defaultModel":"host"}');
  await write(host, "extensions/host.ts", "host extension");
  await write(host, "npm/node_modules/example/index.js", "host dependency");
  await write(host, "web-search-cache/result.json", "cache");
  await write(host, "bin/rg", "binary");

  await sync();

  assert.deepEqual(await fs.readFile(path.join(host, "skills/scout/assets/input.bin")), binary);
  assert.equal(await read(host, "auth.json"), '{"desktop":{"type":"api_key","key":"d"}}');
  assert.equal(await read(desktop, "settings.json"), '{"defaultModel":"host"}');
  assert.equal(await read(desktop, "extensions/host.ts"), "host extension");
  for (const file of ["sessions", "extensions/deps/node_modules"]) await missing(host, file);
  for (const file of ["npm", "web-search-cache", "bin"]) await missing(desktop, file);
  if (process.platform !== "win32") assert.equal((await fs.stat(path.join(host, "auth.json"))).mode & 0o777, 0o600);
});

test("a host the one-way sync left behind takes the desktop's changes and keeps its own files", async (t) => {
  const { desktop, host, sync } = await profiles(t);
  const settings = JSON.stringify({ defaultModel: "desktop", theme: "dark" });
  await write(desktop, "settings.json", settings);
  await write(desktop, "AGENTS.md", "Edited on the desktop.");
  await write(host, "settings.json", JSON.stringify({ defaultModel: "old", theme: "dark", lastChangelogVersion: "1" }));
  await write(host, "AGENTS.md", "Original.");
  await write(host, "skills/removed/SKILL.md", "Removed from the desktop.");
  await write(host, "extensions/host.ts", "host extension");
  await write(host, "auth.json", '{"example":{"type":"api_key","key":"host"}}');
  const mirrored = ["settings.json", "AGENTS.md", "skills/removed/SKILL.md"];
  await write(`${host}-sync`, "files.json", JSON.stringify(mirrored));

  await sync();

  for (const side of [desktop, host]) {
    assert.equal(await read(side, "settings.json"), settings);
    assert.equal(await read(side, "AGENTS.md"), "Edited on the desktop.");
    await missing(side, "skills");
    assert.equal(await read(side, "extensions/host.ts"), "host extension");
    assert.equal(await read(side, "auth.json"), '{"example":{"type":"api_key","key":"host"}}');
  }
  assert.deepEqual(await fs.readdir(`${host}-sync`), ["base.json"]);

  await write(host, "AGENTS.md", "Edited on the host.");
  await sync();
  assert.equal(await read(desktop, "AGENTS.md"), "Edited on the host.");
});

test("each side keeps the other's changes, including deletions and a file replaced by a folder", async (t) => {
  const { desktop, host, sync } = await profiles(t);
  await write(desktop, "AGENTS.md", "Original instructions.");
  await write(desktop, "custom", "flat");
  await write(desktop, "prompts/review.md", "Review.");
  await sync();

  await write(host, "AGENTS.md", "Host instructions.");
  await fs.rm(path.join(host, "prompts/review.md"));
  await fs.rm(path.join(desktop, "custom"));
  await write(desktop, "custom/resource.md", "nested");
  await sync();

  assert.equal(await read(desktop, "AGENTS.md"), "Host instructions.");
  await missing(desktop, "prompts");
  assert.equal(await read(host, "custom/resource.md"), "nested");

  await write(host, "custom/local.txt", "a file only the host has");
  await fs.rm(path.join(desktop, "custom"), { recursive: true });
  await write(desktop, "custom", "flat again");
  await assert.rejects(sync(), /nonempty directory/);
  assert.equal(await read(host, "custom/local.txt"), "a file only the host has");
});

test("a copy removed as a whole is refilled, not taken as deleting the profile everywhere", async (t) => {
  const { desktop, host, sync } = await profiles(t);
  await write(desktop, "auth.json", "{}");
  await write(desktop, "skills/scout/SKILL.md", "Scout.");
  await sync();

  await fs.rm(host, { recursive: true });
  await sync();
  for (const side of [desktop, host]) {
    assert.equal(await read(side, "auth.json"), "{}");
    assert.equal(await read(side, "skills/scout/SKILL.md"), "Scout.");
  }

  await fs.rm(desktop, { recursive: true });
  await sync();
  assert.equal(await read(desktop, "skills/scout/SKILL.md"), "Scout.");

  await fs.rm(path.join(host, "skills"), { recursive: true });
  await sync();
  await missing(desktop, "skills");
  assert.equal(await read(desktop, "auth.json"), "{}");
});

test("sign-ins and settings changed on both sides merge by key", async (t) => {
  const { desktop, host, sync } = await profiles(t);
  const credential = (key) => ({ type: "oauth", access: key, refresh: key });
  await write(desktop, "auth.json", JSON.stringify({ shared: credential("old"), removed: credential("old") }));
  await write(desktop, "settings.json", JSON.stringify({ defaultModel: "a", theme: "dark" }));
  await sync();

  await write(host, "auth.json", JSON.stringify({ shared: credential("refreshed on the host") }));
  await write(
    desktop,
    "auth.json",
    JSON.stringify({ shared: credential("old"), removed: credential("old"), new: credential("desktop") }),
  );
  await write(host, "settings.json", JSON.stringify({ defaultModel: "host", theme: "dark" }));
  await write(desktop, "settings.json", JSON.stringify({ defaultModel: "desktop", theme: "light" }));
  await sync();

  const auth = { shared: credential("refreshed on the host"), new: credential("desktop") };
  assert.deepEqual(await json(desktop, "auth.json"), auth);
  assert.deepEqual(await json(host, "auth.json"), auth);
  assert.deepEqual(await json(host, "settings.json"), { defaultModel: "desktop", theme: "light" });
});

test("a sign-in Pi refreshes while a sync runs isn't overwritten, and reaches the desktop", async (t) => {
  const { desktop, host, sync } = await profiles(t);
  const token = (refresh) => ({ type: "oauth", refresh });
  await write(desktop, "auth.json", JSON.stringify({ host: token("spent") }));
  await sync();
  await write(desktop, "auth.json", JSON.stringify({ host: token("spent"), desktop: token("new") }));
  await write(host, "AGENTS.md", "Host instructions.");
  const files = desktopProfile(Uri.file(desktop), async () => {});
  let refreshed = false;
  const racing = {
    ...files,
    async write(path, contents) {
      await files.write(path, contents);
      if (refreshed) return;
      refreshed = true;
      await write(host, "auth.json", JSON.stringify({ host: token("fresh") }));
    },
  };
  await sync(racing);
  assert(refreshed);
  for (const side of [desktop, host])
    assert.deepEqual(await json(side, "auth.json"), { host: token("fresh"), desktop: token("new") });
});

test("a sync waits for Pi's lock on auth.json, and keeps what Pi wrote holding it", async (t) => {
  const { desktop, host, sync } = await profiles(t);
  const token = (refresh) => ({ type: "oauth", refresh });
  await write(desktop, "auth.json", JSON.stringify({ host: token("spent") }));
  await sync();
  await write(desktop, "auth.json", JSON.stringify({ host: token("spent"), desktop: token("new") }));

  const release = await lockfile.lock(path.join(host, "auth.json"), { stale: 30_000 });
  const syncing = sync();
  await delay(200);
  await write(host, "auth.json", JSON.stringify({ host: token("fresh") }));
  await release();
  await syncing;
  for (const side of [desktop, host])
    assert.deepEqual(await json(side, "auth.json"), { host: token("fresh"), desktop: token("new") });
  await missing(host, "auth.json.lock");
});

test("other conflicts keep the desktop's version, but an edit beats a deletion", async (t) => {
  const { desktop, host, sync } = await profiles(t);
  await write(desktop, "AGENTS.md", "Original.");
  await write(desktop, "prompts/review.md", "Review.");
  await write(desktop, "settings.json", "{}");
  await sync();

  await write(desktop, "AGENTS.md", "Desktop edit.");
  await write(host, "AGENTS.md", "Host edit.");
  await fs.rm(path.join(desktop, "prompts/review.md"));
  await write(host, "prompts/review.md", "Review carefully.");
  await write(desktop, "settings.json", "// not JSON");
  await write(host, "settings.json", '{"theme":"dark"}');
  await sync();

  for (const side of [desktop, host]) {
    assert.equal(await read(side, "AGENTS.md"), "Desktop edit.");
    assert.equal(await read(side, "prompts/review.md"), "Review carefully.");
    assert.equal(await read(side, "settings.json"), "// not JSON");
  }
});

test("an interrupted desktop read or a filename conflict changes nothing", async (t) => {
  const { desktop, host, sync } = await profiles(t);
  await write(desktop, "AGENTS.md", "Original.");
  await sync();
  await write(desktop, "AGENTS.md", "Replacement.");

  const failing = {
    read: async () => {
      throw new Error("Desktop disconnected");
    },
    write: assert.fail,
    delete: assert.fail,
  };
  await assert.rejects(sync(failing), /Desktop disconnected/);
  assert.equal(await read(host, "AGENTS.md"), "Original.");

  await write(desktop, "Agents/one.md", "one");
  await write(host, "agents/two.md", "two");
  await assert.rejects(sync(), /'Agents' and 'agents' conflict/);
  assert.equal(await read(host, "AGENTS.md"), "Original.");
  assert.deepEqual((await fs.readdir(host)).sort(), ["AGENTS.md", "agents"]);
  assert.deepEqual((await fs.readdir(desktop)).sort(), ["AGENTS.md", "Agents"]);

  await fs.rm(path.join(desktop, "Agents"), { recursive: true });
  await sync();
  assert.equal(await read(host, "AGENTS.md"), "Replacement.");
  assert.equal(await read(desktop, "agents/two.md"), "two");
});

test("neither side's symbolic links are followed", { skip: process.platform === "win32" }, async (t) => {
  const { root, desktop, host, sync } = await profiles(t);
  const outside = path.join(root, "outside");
  await write(outside, "private.txt", "outside the profile");
  await fs.symlink(outside, path.join(desktop, "skills"));
  await fs.symlink(path.join(outside, "private.txt"), path.join(desktop, "AGENTS.md"));
  await write(host, "skills/scout/SKILL.md", "Scout.");
  await fs.symlink(outside, path.join(host, "prompts"));

  await assert.rejects(sync(), /a parent is not a directory/);
  assert.deepEqual(await fs.readdir(outside), ["private.txt"]);
  await missing(host, "AGENTS.md");

  await fs.rm(path.join(desktop, "skills"));
  await sync();
  assert.equal(await read(desktop, "skills/scout/SKILL.md"), "Scout.");
  await missing(desktop, "prompts");
  assert.equal(await read(outside, "private.txt"), "outside the profile");
});
