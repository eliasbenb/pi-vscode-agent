const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { mkdtemp, readFile, rm, stat, realpath } = require("node:fs/promises");
const { createServer } = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { fileURLToPath } = require("node:url");
const { Runtime, startHost, selectAgentDirectory } = require("#/host/runtime");
const { parsePort } = require("#/common");
const { probe } = require("#/ahp/client");
const { deletePiSession, listPiSessionPage } = require("#/ahp/sessions");

async function bound() {
  const server = createServer();
  await new Promise((done, fail) => server.once("error", fail).listen(0, "127.0.0.1", done));
  return { port: server.address().port, close: () => new Promise((done) => server.close(done)) };
}
async function launch(t) {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi workspace ")));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const server = await bound();
  await server.close();
  return {
    node: process.execPath,
    cli: require.resolve("#/test/fixtures/host.cjs"),
    cwd,
    stateDir: path.join(cwd, "state"),
    port: server.port,
    token: randomBytes(32).toString("base64url"),
    signal: AbortSignal.timeout(30000),
  };
}

test("parse only valid loopback port numbers", () => {
  assert.equal(parsePort(" 31415 "), 31415);
  for (const input of ["", "0", "-1", "65536", "1e4", "http://localhost:31415", "127.0.0.1:31415"]) {
    assert.equal(parsePort(input), undefined);
  }
});

test("use an explicit absolute Pi profile or inherit the host's profile", () => {
  const profile = path.resolve("existing Pi profile");
  assert.equal(selectAgentDirectory(profile, "~/agent"), profile);
  assert.equal(selectAgentDirectory("", "~/agent"), "~/agent");
  assert.throws(() => selectAgentDirectory("project-relative"), /absolute path/);
});

test("start and restart a host on the same port", async (t) => {
  const options = await launch(t);
  const agentDirectory = path.join(options.cwd, "Pi profile");
  const host = await startHost({ ...options, agentDirectory });
  try {
    assert.equal(await readFile(path.join(options.stateDir, "profile-path"), "utf8"), agentDirectory);
    assert.equal(host.health.modelCount, 1);
    assert.equal(fileURLToPath(host.health.defaultDirectory), options.cwd);
    if (process.platform !== "win32")
      assert.equal((await stat(path.join(options.stateDir, "settings.json"))).mode & 0o777, 0o600);
    await assert.rejects(probe(options.port, randomBytes(32).toString("base64url")), /rejected the connection token/);
  } finally {
    await host.stop();
  }
  assert.deepEqual(await host.exit, { code: 0, signal: null });
  await assert.rejects(probe(options.port, options.token), /could not be opened/);
  const reopened = await startHost(options);
  await reopened.stop();
});

test("list and delete sessions in the current project", async (t) => {
  const options = await launch(t);
  const host = await startHost(options);
  try {
    const listener = { ...options, directory: host.health.defaultDirectory };
    const first = await listPiSessionPage(listener);
    assert.deepEqual(first, { items: [], nextCursor: "older" });
    const older = await listPiSessionPage(listener, first.nextCursor);
    assert.equal(older.items.length, 1);
    const [session] = older.items;
    assert.equal(session.title, "Project session");
    await assert.rejects(deletePiSession(listener, { resource: "ahp-session:/missing" }), /could not confirm deletion/);
    await deletePiSession(listener, session);
    assert.deepEqual((await listPiSessionPage(listener, first.nextCursor)).items, []);
  } finally {
    await host.stop();
  }
});

test("decline a port collision rather than connecting to the preexisting listener", async (t) => {
  const options = await launch(t);
  const occupied = await bound();
  t.after(occupied.close);
  await assert.rejects(startHost({ ...options, port: occupied.port }), /port .* already in use/);
});

test("lease prevents another window from using the environment at the same time", async (t) => {
  const options = await launch(t);
  const runtime = new Runtime(path.join(options.cwd, "storage"));
  const release = await runtime.acquire(() => assert.fail("lease compromised"));
  try {
    await assert.rejects(
      runtime.acquire(() => {}),
      /could not lock/i,
    );
  } finally {
    await release();
  }
  await (
    await runtime.acquire(() => {})
  )();
});
