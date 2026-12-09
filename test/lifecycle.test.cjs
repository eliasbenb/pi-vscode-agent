const assert = require("node:assert/strict");
const { test } = require("node:test");
const { HostLifecycle } = require("#/host/lifecycle");

test("closing waits for an in-flight start, then unregisters and stops the host exactly once", async () => {
  const events = [];
  const pending = Promise.withResolvers();
  const lifecycle = new HostLifecycle();
  const start = lifecycle.run(async () => {
    lifecycle.host = await pending.promise;
    lifecycle.registration = { dispose: () => events.push("unregister") };
    events.push("started");
  });
  await Promise.resolve();
  const closing = lifecycle.close();
  assert.equal(lifecycle.close(), closing);
  pending.resolve({ stop: async () => events.push("stop") });
  await Promise.all([start, closing]);
  assert.deepEqual(events, ["started", "unregister", "stop"]);
});

test("closing cancels new steps, and the host still stops if unregistering fails", async () => {
  const events = [];
  const lifecycle = new HostLifecycle();
  lifecycle.registration = {
    dispose() {
      events.push("unregister");
      throw Error("unregister failed");
    },
  };
  lifecycle.host = { stop: async () => events.push("stop") };
  const closing = assert.rejects(lifecycle.close(), /unregister failed/);
  assert.throws(() => lifecycle.run(assert.fail), { name: "AbortError" });
  await closing;
  assert.deepEqual(events, ["unregister", "stop"]);
});
