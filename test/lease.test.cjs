const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { tmpdir } = require("node:os");
const { test } = require("node:test");
const { FailureStreak } = require("#/host/lease-policy");
const { isLeaseHost } = require("#/host/identity");

test("a health failure only counts when it repeats without a success in between", () => {
  const streak = new FailureStreak(3);
  assert.deepEqual([streak.fail(), streak.fail()], [false, false]);
  streak.ok();
  assert.deepEqual([streak.fail(), streak.fail(), streak.fail(), streak.fail()], [false, false, true, true]);
});

test("a reused PID isn't mistaken for the lease's host", async (t) => {
  const proc = await fs.mkdtemp(path.join(tmpdir(), "pi-proc-"));
  t.after(() => fs.rm(proc, { recursive: true, force: true }));
  // Without procfs there is nothing to compare, so the PID is trusted as before.
  assert.equal(await isLeaseHost(10, "window-a", proc), true);
  await fs.mkdir(path.join(proc, "self"));
  await fs.mkdir(path.join(proc, "10"));
  await fs.writeFile(path.join(proc, "10", "environ"), "HOME=/x\0PI_VSCODE_GENERATION=window-a\0PATH=/bin\0");
  await fs.mkdir(path.join(proc, "11"));
  await fs.writeFile(path.join(proc, "11", "environ"), "HOME=/x\0PI_VSCODE_GENERATION=window-b\0");
  await fs.mkdir(path.join(proc, "12"));
  await fs.writeFile(path.join(proc, "12", "environ"), "");
  assert.equal(await isLeaseHost(10, "window-a", proc), true);
  assert.equal(await isLeaseHost(10, "window-", proc), false);
  assert.equal(await isLeaseHost(11, "window-a", proc), false);
  assert.equal(await isLeaseHost(12, "window-a", proc), false); // A zombie or kernel thread.
  assert.equal(await isLeaseHost(13, "window-a", proc), false); // Gone.
});
