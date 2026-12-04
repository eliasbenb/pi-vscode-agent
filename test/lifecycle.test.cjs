const assert = require("node:assert/strict");
const { test } = require("node:test");
const { HostLifecycle } = require("#/host/lifecycle");

test("shutdown waits for an in-flight project lease and releases it exactly once", async () => {
  const events = [];
  const pending = Promise.withResolvers();
  const lifecycle = new HostLifecycle();
  lifecycle.unregister = async () => {
    events.push("unregister");
  };
  const start = lifecycle.run(async () => {
    lifecycle.lease = await pending.promise;
    events.push("started");
  });
  await Promise.resolve();
  const closing = lifecycle.close(true);
  assert.equal(lifecycle.close(), closing);
  pending.resolve({
    release: async (forget) => {
      events.push(`release:${forget}`);
    },
  });
  await Promise.all([start, closing]);
  assert.deepEqual(events, ["started", "release:true", "unregister"]);
});

test("aborting a scope waits for registration, and cleanup still runs if stopping fails", async () => {
  const events = [];
  const edit = Promise.withResolvers();
  const lifecycle = new HostLifecycle();
  lifecycle.lease = {
    release: async () => {
      events.push("stop");
      throw Error("stop failed");
    },
  };
  lifecycle.unregister = async () => {
    events.push("unregister");
  };
  const pending = lifecycle.run(async () => {
    await edit.promise;
    events.push("registered");
  });
  await Promise.resolve();
  const closing = assert.rejects(lifecycle.close(), /stop failed/);
  assert.throws(() => lifecycle.run(assert.fail), { name: "AbortError" });
  assert.deepEqual(events, []);
  edit.resolve();
  await Promise.all([pending, closing]);
  assert.deepEqual(events, ["registered", "stop", "unregister"]);
});
