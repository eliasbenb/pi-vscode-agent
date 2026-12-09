const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { mkdir, mkdtemp, readdir, realpath, rm, writeFile } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");

const preload = path.resolve(__dirname, "../dist/test/host/preload.mjs");
// Not the variables of a Pi host these tests may run in.
const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PI_")));

// pi-ahp's module layout and storage contract, reduced to what the preload hooks.
const FILES = {
  "node_modules/@earendil-works/pi-coding-agent/package.json": JSON.stringify({
    type: "module",
    exports: "./index.js",
  }),
  "node_modules/@earendil-works/pi-coding-agent/index.js": `
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;
export class SessionManager {
  static create(cwd, dir, { id }) {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, id + ".jsonl");
    writeFileSync(file, JSON.stringify({ type: "session", id, cwd }) + "\\n");
    return file;
  }
  static open(file) {
    const { cwd } = JSON.parse(readFileSync(file, "utf8"));
    return { getCwd: () => cwd };
  }
}`,
  "node_modules/pi-ahp/package.json": JSON.stringify({ type: "module" }),
  "node_modules/pi-ahp/dist/bin/cli.js": `import "../host/serve.js";`,
  "node_modules/pi-ahp/dist/host/serve.js": `
import { createDefaultPiSessionStorage } from "../pi/session-storage.js";
import { createPiHost } from "./pi-host.js";
const { sessionStorage } = await createPiHost({ sessionStorage: createDefaultPiSessionStorage({}) });
const [action, id] = process.argv.slice(2);
const result =
  action === "create" ? sessionStorage.createSessionManager(process.cwd(), id)
  : action === "find" ? (await sessionStorage.catalogue.findSessionFile(id)) ?? null
  : (await sessionStorage.catalogue.list()).items.map((item) => item.resource);
process.stdout.write(JSON.stringify(result), () => process.exit(0));`,
  "node_modules/pi-ahp/dist/host/pi-host.js": `
export async function createPiHost(options) {
  return { host: { accept() {} }, sessionStorage: options.sessionStorage };
}`,
  "node_modules/pi-ahp/dist/pi/session-storage.js": `
import { join } from "node:path";
import { getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { PiSessionCatalogue } from "./session-catalogue.js";
export function createDefaultPiSessionStorage(metadata) {
  return {
    catalogue: new PiSessionCatalogue(join(getAgentDir(), "sessions"), metadata),
    createSessionManager: (cwd, id) => SessionManager.create(cwd, join(getAgentDir(), "sessions", "--profile--"), { id }),
  };
}`,
  "node_modules/pi-ahp/dist/pi/session-catalogue.js": `
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
export class PiSessionCatalogue {
  constructor(root) { this.root = root; }
  files() {
    let directories = [];
    try { directories = readdirSync(this.root); } catch { return []; }
    return directories.flatMap((directory) => {
      try {
        return readdirSync(join(this.root, directory)).map((name) => join(this.root, directory, name));
      } catch { return []; }
    });
  }
  async findSessionFile(id) {
    return this.files().find((file) => JSON.parse(readFileSync(file, "utf8")).id === id);
  }
  async list() {
    return {
      items: this.files().map((file) => {
        const { id, cwd } = JSON.parse(readFileSync(file, "utf8"));
        return { resource: "ahp-session:/" + id, workingDirectories: [pathToFileURL(cwd).href] };
      }),
    };
  }
}`,
};

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-history-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(FILES)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), text);
  }
  const folder = path.join(root, "project");
  const profile = path.join(root, "pi-profile");
  await mkdir(folder);
  const cli = path.join(root, "node_modules/pi-ahp/dist/bin/cli.js");
  const run = (history, ...args) => runWith({}, history, ...args);
  const runWith = (extra, history, ...args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", preload, cli, ...args], {
        cwd: folder,
        env: { ...inherited, PI_CODING_AGENT_DIR: profile, PI_VSCODE_HISTORY: history, ...extra },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr))));
    });
  const workspace = (name) => path.join(root, "workspaceStorage", name, "pi-history", "folder-id");
  return {
    root,
    folder,
    profile,
    run,
    runWith,
    folderWorkspace: workspace("folder"),
    fileWorkspace: workspace("file"),
  };
}

test("two workspaces that select the same folder cannot list or reopen each other's chats", async (t) => {
  const { run, folderWorkspace, fileWorkspace, profile } = await fixture(t);
  const mine = randomUUID();
  const theirs = randomUUID();
  const created = await run(folderWorkspace, "create", mine);
  assert(created.startsWith(folderWorkspace + path.sep));
  assert((await run(fileWorkspace, "create", theirs)).startsWith(fileWorkspace + path.sep));

  assert.deepEqual(await run(folderWorkspace, "list"), [`ahp-session:/${mine}`]);
  assert.deepEqual(await run(fileWorkspace, "list"), [`ahp-session:/${theirs}`]);
  assert.equal(await run(fileWorkspace, "find", mine), null);
  assert.equal(await run(folderWorkspace, "find", theirs), null);

  assert.equal(await run(folderWorkspace, "find", mine), created);
  await assert.rejects(readdir(path.join(profile, "sessions")), { code: "ENOENT" });
});

test("existing Pi profile history is neither imported nor removed", async (t) => {
  const { run, folder, folderWorkspace, profile } = await fixture(t);
  const id = randomUUID();
  const legacy = path.join(profile, "sessions", "--project--");
  await mkdir(legacy, { recursive: true });
  await writeFile(path.join(legacy, `${id}.jsonl`), `${JSON.stringify({ type: "session", id, cwd: folder })}\n`);
  assert.deepEqual(await run(folderWorkspace, "list"), []);
  assert.equal(await run(folderWorkspace, "find", id), null);
  assert.deepEqual(await readdir(legacy), [`${id}.jsonl`]);
});

test("the host refuses to start without this workspace's history", async (t) => {
  const { run } = await fixture(t);
  await assert.rejects(run("", "list"), /PI_VSCODE_HISTORY must name this workspace's Pi history/);
  await assert.rejects(run("relative/history", "list"), /PI_VSCODE_HISTORY/);
});

test("a managed host refuses to start if pi-ahp bypasses the extension's credentials", async (t) => {
  const { root, runWith, folderWorkspace } = await fixture(t);
  const ahp = path.join(root, "ahp");
  await mkdir(ahp);
  await assert.rejects(
    runWith({ PI_VSCODE_CREDENTIALS: "1", PI_AHP_DIR: ahp }, folderWorkspace, "list"),
    /didn't use the extension's Pi credentials/,
  );
});
