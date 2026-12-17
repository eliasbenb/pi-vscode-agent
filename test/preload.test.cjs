const { execFile } = require("node:child_process");
const { mkdtemp, rm, writeFile } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { promisify } = require("node:util");

const runNode = promisify(execFile);
const preload = path.resolve(__dirname, "../dist/test/host/preload.mjs");

test("workers and forked processes that inherit the host preload don't start another host", async (t) => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-preload-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const entry = path.join(cwd, "host-and-worker.mjs");
  await writeFile(
    entry,
    `
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { isMainThread, parentPort, Worker } from "node:worker_threads";

if (process.argv[2] === "forked") {
  process.send(process.env.PI_VSCODE_HOST_PID);
} else if (isMainThread) {
  const host = process.env.PI_VSCODE_HOST_PID;
  assert.equal(host, String(process.pid));
  const worker = new Worker(new URL(import.meta.url));
  let reply;
  worker.on("message", (message) => {
    if (message === "ready") setTimeout(() => worker.postMessage("tool result"), 50);
    else reply = message;
  });
  const [code] = await once(worker, "exit");
  assert.equal(code, 0);
  assert.equal(reply, "tool result");
  const child = fork(new URL(import.meta.url), ["forked"]);
  const [[message], [childCode]] = await Promise.all([once(child, "message"), once(child, "exit")]);
  assert.equal(message, host);
  assert.equal(childCode, 0);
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
      PI_VSCODE_HOST_PID: undefined,
    },
    timeout: 5000,
  });
});
