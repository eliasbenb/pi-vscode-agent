const assert = require("node:assert/strict");
const { test } = require("node:test");
const { HostLifecycle } = require("#/host/lifecycle");

function setup(launch, install) {
  const events = [];
  let compromise;
  const lifecycle = new HostLifecycle(
    {
      install,
      acquire: async (onCompromised) => {
        compromise = onCompromised;
        events.push("acquire");
        return async () => {
          events.push("release");
        };
      },
    },
    async () => {
      events.push("unregister");
    },
    (error) => {
      events.push(error.message);
    },
    launch,
  );
  return { events, lifecycle, compromise: () => compromise() };
}

function deferredHost(events) {
  const { promise: exit, resolve: finish } = Promise.withResolvers();
  return {
    exit,
    finish,
    stop: async () => {
      events.push("stop");
      finish({ code: 0, signal: null });
    },
  };
}

test("shutdown waits for an acquiring lease and releases it exactly once", async () => {
  const events = [];
  const lease = Promise.withResolvers();
  const scope = new HostLifecycle(
    { acquire: () => lease.promise },
    async () => {
      events.push("unregister");
    },
    assert.fail,
  );
  const started = assert.rejects(scope.acquire(), { name: "AbortError" });
  await Promise.resolve(); // acquire was dispatched, but has not yet returned a lease.
  const closing = scope.close();
  assert.equal(closing, scope.close());
  lease.resolve(async () => {
    events.push("release");
  });
  await Promise.all([started, closing]);
  assert.deepEqual(events, ["unregister", "release"]);
});

test("a child that becomes ready during shutdown is still stopped", async () => {
  const launch = Promise.withResolvers();
  const { lifecycle, events } = setup(() => launch.promise);
  await lifecycle.acquire();
  const starting = assert.rejects(lifecycle.start({}), { name: "AbortError" });
  await Promise.resolve();
  const closing = lifecycle.close();
  launch.resolve(deferredHost(events));
  await Promise.all([starting, closing]);
  assert.deepEqual(events, ["acquire", "stop", "unregister", "release"]);
});

test("shutdown cannot remove settings or release the lock while registration is in flight", async () => {
  const { lifecycle, events } = setup();
  await lifecycle.acquire();
  const ready = Promise.withResolvers();
  const write = lifecycle.run(async () => {
    events.push("register");
    await ready.promise;
    events.push("registered");
  });
  await Promise.resolve();
  const closing = lifecycle.close();
  assert.deepEqual(events, ["acquire", "register"]);
  ready.resolve();
  await Promise.all([write, closing]);
  assert.deepEqual(events, ["acquire", "register", "registered", "unregister", "release"]);
});

test("planned restart keeps the lease and does not report an unexpected exit", async () => {
  const { lifecycle, events } = setup(async () => deferredHost(events));
  await lifecycle.acquire();
  await lifecycle.start({});
  await lifecycle.stopHost();
  await lifecycle.start({});
  await lifecycle.close();
  assert.deepEqual(events, ["acquire", "stop", "stop", "unregister", "release"]);
});

test("an update keeps Pi running until the replacement is ready", async () => {
  const ready = Promise.withResolvers();
  const { lifecycle, events } = setup(
    async () => deferredHost(events),
    async (_node, signal, beforeReplace) => {
      events.push("staging");
      await ready.promise;
      signal.throwIfAborted();
      if (beforeReplace) await beforeReplace();
      events.push("replace");
    },
  );
  await lifecycle.acquire();
  await lifecycle.start({});
  const update = lifecycle.install(process.execPath, new AbortController().signal, () => events.push("disconnect"));
  await Promise.resolve();
  assert.deepEqual(events, ["acquire", "staging"]);
  ready.resolve();
  await update;
  assert.deepEqual(events, ["acquire", "staging", "disconnect", "stop", "replace"]);
  await lifecycle.close();
});

test("a stolen lease stops its child but leaves registration cleanup to the new owner", async () => {
  const { lifecycle, events, compromise } = setup(async () => deferredHost(events));
  await lifecycle.acquire();
  await lifecycle.start({});
  compromise();
  assert(lifecycle.signal.aborted);
  await lifecycle.close();
  assert.match(events[1], /lost its environment lock/);
  assert.deepEqual(events.slice(2), ["stop", "release"]);
});
