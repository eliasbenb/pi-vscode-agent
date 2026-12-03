const assert = require("node:assert/strict");
const { test } = require("node:test");
const { PI_HOST_NAME, SettingsRegistration, readJournal } = require("#/connection/registration");

const pi = {
  name: PI_HOST_NAME,
  address: "127.0.0.1:31415",
  connectionToken: "fake-test-token",
};
const user = { name: "User host", address: "example.test:9999", extra: "keep" };
function setup(initial, initialJournal = []) {
  const state = { entries: initial, entriesSaved: initialJournal, excluded: false, writes: 0 };
  const store = {
    checkAvailable() {},
    read: () => state.entries ?? [],
    write: async (entries, phase) => {
      if (phase === "register") assert(state.excluded);
      state.entries = entries;
      state.writes++;
    },
    excludeFromSync: async () => {
      state.excluded = true;
    },
  };
  const journal = {
    read: async () => state.entriesSaved,
    write: async (entries) => {
      state.entriesSaved = entries;
    },
  };
  return { state, store, journal, adapter: new SettingsRegistration(store, journal) };
}

test("registration changes leave other hosts alone", async () => {
  const { state, adapter } = setup([user]);
  await adapter.register(pi);
  await adapter.register(pi);
  assert.equal(state.writes, 1);
  const forwarded = { ...pi, address: "127.0.0.1:32123" };
  await adapter.register(forwarded);
  assert.deepEqual(state.entries, [user, forwarded]);
  assert.equal(await adapter.remove(), false);
  assert.deepEqual(state.entries, [user]);
  assert.deepEqual(state.entriesSaved, []);
});

test("never replace an edited entry carrying the workspace's token", async () => {
  const edited = { ...pi, name: "Renamed Pi", address: "localhost:3000" };
  const { state, adapter } = setup([user, edited], [pi]);
  await assert.rejects(adapter.register(pi), /user-edited/);
  assert.equal(await adapter.remove(), true);
  assert.deepEqual(state.entries, [user, edited]);
  assert.equal(state.writes, 0);
});

test("migrate previous host labels using the existing secret journal", async () => {
  assert.equal(PI_HOST_NAME, "pi-vscode-agent");
  for (const name of ["Pi", "Pi (pi-vscode-agent · 1bcdc12cca)"]) {
    const legacy = { ...pi, name };
    const otherPi = { ...user, name: "Pi" };
    const { state, adapter } = setup([otherPi, legacy], [legacy]);
    await adapter.register(pi);
    assert.deepEqual(state.entries, [otherPi, pi]);
    assert.deepEqual(state.entriesSaved, [pi]);
  }
});

test("a shared display name does not make another Pi host ours", async () => {
  const other = { ...user, name: PI_HOST_NAME };
  const { state, adapter } = setup([other]);
  await adapter.register(pi);
  assert.deepEqual(state.entries, [other, pi]);
  assert.equal(await adapter.remove(), false);
  assert.deepEqual(state.entries, [other]);
});

test("reject another host at the same endpoint and preserve it", async () => {
  const other = { ...user, address: "ws://localhost:31415/" };
  const { state, adapter } = setup([other]);
  await assert.rejects(adapter.register(pi), /another host/);
  assert.deepEqual(state.entries, [other]);
});

test("recognize the same host entered as HTTPS or WSS", async () => {
  const other = { ...user, address: "https://localhost/" };
  const { state, adapter } = setup([other]);
  await assert.rejects(adapter.register({ ...pi, address: "wss://127.0.0.1:443" }), /another host/);
  assert.deepEqual(state.entries, [other]);
});

test("abort settings write when another writer changes the list during journaling", async () => {
  const { state, store, journal } = setup([]);
  const adapter = new SettingsRegistration(store, {
    ...journal,
    write: async (owned) => {
      await journal.write(owned);
      if (owned.length) state.entries = [user, pi];
    },
  });
  await assert.rejects(adapter.register(pi), /changed in another window/);
  assert.deepEqual(state.entriesSaved, []);
  await adapter.remove();
  assert.deepEqual(state.entries, [user, pi]);
  assert.equal(state.writes, 0);
});

test("reject a malformed secret journal rather than guessing ownership", () => {
  for (const value of ["{", "null", "[null]", JSON.stringify([user])]) {
    assert.throws(() => readJournal(value), /registration is unreadable/);
  }
  assert.deepEqual(readJournal(JSON.stringify([pi])), [pi]);
});

test("remove a stale journaled registration after reopening", async () => {
  const { state, adapter } = setup([pi], [pi]);
  await adapter.remove();
  assert.equal(state.entries, undefined);
  assert.deepEqual(state.entriesSaved, []);
});

test("do not save a token when the settings-sync exclusion fails", async () => {
  const { state, store, journal } = setup([]);
  await assert.rejects(
    new SettingsRegistration(
      {
        ...store,
        excludeFromSync: async () => {
          throw new Error("sync");
        },
      },
      journal,
    ).register(pi),
    /sync/,
  );
  assert.equal(state.writes, 0);
  assert.deepEqual(state.entriesSaved, []);
});
