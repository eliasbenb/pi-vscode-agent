const assert = require("node:assert/strict");
const { test } = require("node:test");
const { ownership, planRegistration, readOwner, RegistrationConflict } = require("#/connection/registration-plan");

const host = (name, port, token = `fixture-${port}`) => ({
  name,
  address: `127.0.0.1:${port}`,
  connectionToken: token,
});
const record = (host, active) => ({ owner: ownership(host), active });

test("only uniquely identified expired entries are removed; edited and duplicated entries stay", () => {
  const expired = host("app", 8123);
  const edited = host("docs", 8124);
  const copied = host("api", 8125);
  const active = host("live", 8126);
  const user = { ...edited, name: "user's docs", extra: true };
  const current = [expired, user, copied, active, copied];
  const owners = [
    record(expired, false),
    record(edited, false),
    record(copied, false),
    record(active, false),
    record(active, true),
  ];
  const plan = planRegistration(current, owners);
  assert.deepEqual(plan.remove, [0]);
  assert.deepEqual(plan.entries, [user, copied, active, copied]);
  assert.equal(plan.preserved, true);
  assert.equal(current.length, 5);
});

test("labels do not confer ownership; address aliases and reused tokens are rejected", () => {
  const current = [host("Alpha", 8123)];
  assert.equal(planRegistration(current, [], host("alpha", 8124)).registration.name, "alpha (2)");
  assert.throws(
    () => planRegistration(current, [], { ...host("beta", 8124), address: "ws://localhost:8123/" }),
    RegistrationConflict,
  );
  assert.throws(
    () => planRegistration(current, [], host("beta", 8124, current[0].connectionToken)),
    RegistrationConflict,
  );
  assert.throws(() => planRegistration(current, [], current[0]), RegistrationConflict);
});

test("joining an exact, journaled registration retains the existing name", () => {
  const existing = host("api (2)", 8123);
  const plan = planRegistration([existing], [record(existing, true)], { ...existing, name: "api" });
  assert.deepEqual(plan.registration, existing);
  assert.equal(plan.append, undefined);
});

test("a malformed journal is not permission to edit User Settings", () => {
  const entry = ownership(host("api", 8123));
  assert.deepEqual(readOwner(JSON.stringify(entry)), { ...entry, released: false });
  for (const bad of ["", "{", "null", JSON.stringify({ ...entry, hash: "truncated" })]) {
    assert.throws(() => readOwner(bad), /journal is unreadable/);
  }
});

test("an unowned entry in the way is replaced only when the person agrees", () => {
  const stray = host("old", 8123, "old-token");
  const other = host("other", 9000);
  const requested = host("new", 8123, "new-token");
  const current = [other, stray];

  let conflict;
  try {
    planRegistration(current, [], requested);
  } catch (error) {
    conflict = error;
  }
  assert(conflict instanceof RegistrationConflict);
  assert.deepEqual(
    conflict.entries.map(({ name, address }) => ({ name, address })),
    [{ name: "old", address: "127.0.0.1:8123" }],
  );
  assert.doesNotMatch(JSON.stringify(conflict.entries), /old-token/);
  assert.equal(current.length, 2);

  const plan = planRegistration(current, [], requested, new Set(conflict.entries.map(({ key }) => key)));
  assert.deepEqual(plan.remove, [1]);
  assert.deepEqual(plan.entries, [other, requested]);
  assert.deepEqual(plan.registration, requested);

  // Agreeing to one entry doesn't cover a different one that appeared meanwhile.
  assert.throws(
    () =>
      planRegistration(
        [other, { ...stray, name: "changed" }],
        [],
        requested,
        new Set(conflict.entries.map(({ key }) => key)),
      ),
    RegistrationConflict,
  );
});

test("an entry owned by a running window is never offered for replacement", () => {
  const running = host("running", 8123, "running-token");
  const requested = host("new", 8123, "new-token");
  try {
    planRegistration([running], [record(running, true)], requested);
    assert.fail("expected a rejection");
  } catch (error) {
    assert(!(error instanceof RegistrationConflict));
    assert.match(error.message, /token or address/);
  }
});
