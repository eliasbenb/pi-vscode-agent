const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { syncManagedProfile } = require("#/host/profile-sync");
const { fakeVscode, requireWithVscode, Uri } = require("#/test/fixtures/vscode.cjs");

const { vscode } = fakeVscode(os.tmpdir());
const { readProfileTree } = requireWithVscode(vscode, "#/vscode/profile-files");

async function destination(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-profile-sync-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return path.join(root, "profile");
}

function sync(directory, contents) {
  return syncManagedProfile(
    directory,
    async function* () {
      for (const [path, data] of Object.entries(contents)) yield { path, contents: Buffer.from(data) };
    },
    AbortSignal.timeout(5000),
  );
}

test("the tree copier handles file and directory replacements without deleting host-only contents", async (t) => {
  const dir = await destination(t);
  await sync(dir, { custom: "flat" });
  await sync(dir, { "custom/resource.md": "nested" });
  assert.equal(await fs.readFile(path.join(dir, "custom/resource.md"), "utf8"), "nested");
  await sync(dir, { custom: "flat again" });
  assert.equal(await fs.readFile(path.join(dir, "custom"), "utf8"), "flat again");

  await sync(dir, { "custom/resource.md": "nested" });
  const hostOnly = path.join(dir, "custom", "local.txt");
  await fs.writeFile(hostOnly, "keep me");
  await assert.rejects(sync(dir, { custom: "flat" }), /nonempty directory/);
  await sync(dir, {});
  assert.equal(await fs.readFile(hostOnly, "utf8"), "keep me");
});

test("an interrupted desktop read leaves the previous profile intact", async (t) => {
  const dir = await destination(t);
  await sync(dir, { "AGENTS.md": "original", "extensions/keep.ts": "old extension" });

  await assert.rejects(
    syncManagedProfile(
      dir,
      async function* () {
        yield { path: "AGENTS.md", contents: Buffer.from("replacement") };
        yield { path: "extensions/new.ts", contents: Buffer.from("new extension") };
        throw new Error("Desktop disconnected");
      },
      AbortSignal.timeout(5000),
    ),
    /Desktop disconnected/,
  );

  assert.equal(await fs.readFile(path.join(dir, "AGENTS.md"), "utf8"), "original");
  assert.deepEqual(await fs.readdir(path.join(dir, "extensions")), ["keep.ts"]);
  assert.deepEqual(await fs.readdir(`${dir}-sync`), ["files.json"]);
});

test("the tree copier checks cross-platform filename conflicts before replacing files", async (t) => {
  const dir = await destination(t);
  await sync(dir, { "AGENTS.md": "original" });

  await assert.rejects(sync(dir, { "Agents/one.md": "one", "agents/two.md": "two" }), /'Agents' and 'agents' conflict/);
  assert.equal(await fs.readFile(path.join(dir, "AGENTS.md"), "utf8"), "original");
  assert.deepEqual(await fs.readdir(dir), ["AGENTS.md"]);
});

test("profile discovery and copying do not follow symlinks", { skip: process.platform === "win32" }, async (t) => {
  const dir = await destination(t);
  const outside = path.join(path.dirname(dir), "outside");
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "private.txt"), "outside the profile");
  await fs.mkdir(dir);
  await fs.symlink(outside, path.join(dir, "link"));
  await fs.symlink(path.join(outside, "private.txt"), path.join(dir, "linked.txt"));
  await fs.writeFile(path.join(dir, "AGENTS.md"), "instructions");
  const files = await Array.fromAsync(readProfileTree(Uri.file(dir), AbortSignal.timeout(5000)));
  assert.deepEqual(
    files.map(({ path }) => path),
    ["AGENTS.md"],
  );
  await assert.rejects(sync(dir, { "link/private.txt": "overwrite" }), /a parent is not a directory/);
  assert.equal(await fs.readFile(path.join(outside, "private.txt"), "utf8"), "outside the profile");
});
