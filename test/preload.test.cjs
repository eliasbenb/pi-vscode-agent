const { execFile } = require("node:child_process");
const { mkdtemp, rm, writeFile } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { promisify } = require("node:util");

const runNode = promisify(execFile);
const preload = path.resolve(__dirname, "../dist/test/host/preload.mjs");

test("the inherited host preload leaves the credential broker owned by the host", async (t) => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-preload-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const entry = path.join(cwd, "host-and-worker.mjs");
  await writeFile(
    entry,
    `
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { isMainThread, parentPort, Worker } from "node:worker_threads";

if (process.argv[2] === "forked") {
  process.send("forked");
} else if (isMainThread) {
  const endpoint = readFileSync("broker.json");
  const worker = new Worker(new URL(import.meta.url));
  let reply;
  worker.on("message", (message) => {
    if (message === "ready") setTimeout(() => worker.postMessage("tool result"), 50);
    else reply = message;
  });
  const [code] = await once(worker, "exit");
  assert.equal(code, 0);
  assert.equal(reply, "tool result");
  assert(endpoint.equals(readFileSync("broker.json")), "Worker replaced the host's credential broker endpoint");
  const child = fork(new URL(import.meta.url), ["forked"]);
  const [[message], [childCode]] = await Promise.all([once(child, "message"), once(child, "exit")]);
  assert.equal(message, "forked");
  assert.equal(childCode, 0);
  assert(endpoint.equals(readFileSync("broker.json")), "Fork replaced the host's credential broker endpoint");
  process.exit(0);
} else {
  parentPort.once("message", (message) => parentPort.postMessage(message));
  parentPort.postMessage("ready");
}
`,
  );
  await runNode(process.execPath, ["--import", preload, entry], {
    cwd,
    env: {
      ...process.env,
      NODE_OPTIONS: undefined,
      PI_AHP_DIR: cwd,
      PI_VSCODE_CREDENTIALS: "1",
      PI_VSCODE_HOST_PID: undefined,
    },
    timeout: 5000,
  });
});
