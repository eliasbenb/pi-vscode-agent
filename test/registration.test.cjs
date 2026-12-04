const assert = require("node:assert/strict");
const { test } = require("node:test");
const { ownership, planRegistration, readOwner } = require("#/connection/registration-plan");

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
    /token or address/,
  );
  assert.throws(
    () => planRegistration(current, [], host("beta", 8124, current[0].connectionToken)),
    /token or address/,
  );
  assert.throws(() => planRegistration(current, [], current[0]), /token or address/);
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
