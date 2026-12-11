const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { after, afterEach, beforeEach, mock, test } = require("node:test");
const { parse } = require("jsonc-parser");
const ahp = require("#/ahp/client");
const { ManagedNode, MANAGED_NODE_VERSION } = require("#/host/managed-node");
const runtime = require("#/host/runtime");
const { WorkspaceHost } = require("#/host/workspace-host");
const { fakeVscode, requireWithVscode, Uri } = require("#/test/fixtures/vscode.cjs");

const ID = "eliasbenb.pi-vscode-agent";
const TOKEN = "a".repeat(43);
const root = mkdtempSync(path.join(os.tmpdir(), "pi-extension-test-"));
after(() => rmSync(root, { recursive: true, force: true }));
const desktop = path.join(root, "desktop");
const argv = path.join(desktop, ".vscode", "argv.json");
const ARGV = '// VS Code reads this when it starts.\n{\n\t"enable-crash-reporter": true\n}\n';
/** Where an earlier setup found Pi's folder next to User Settings. */
const DESKTOP_FOLDER = `vscode-userdata://${path.join(desktop, "User", ".pi-vscode-agent")}`;

const fake = fakeVscode(desktop);
const { vscode, state, status, tabs, run } = fake;
const extension = requireWithVscode(vscode, "#/extension");

mock.method(runtime.Runtime.prototype, "resolveNode", async () => ({ node: process.execPath }));
mock.method(runtime.Runtime.prototype, "installed", async () => true);
mock.method(runtime.Runtime.prototype, "loginProviders", async () => [
  { id: "fixture-both", name: "Fixture Both", oauth: true, apiKey: true },
]);
mock.method(ahp, "probe", async () => ({ modelCount: 1 }));
/** Hosts the extension started; the real one is covered by the runtime tests. */
const hosts = [];
mock.method(WorkspaceHost.prototype, "start", async function (options) {
  const host = {
    workspace: this,
    options,
    stopped: false,
    port: options.port ?? 31415,
    token: TOKEN,
    health: { modelCount: state.modelCount },
    stop: async () => void (host.stopped = true),
  };
  hosts.push(host);
  return host;
});

let count = 0;
async function folder(name) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(root, `${name}-`)));
  return { name, uri: Uri.file(directory) };
}
function memento(stores, prefix) {
  return {
    get: (key) => stores.get(prefix + key),
    update: async (key, value) => void stores.set(prefix + key, value),
  };
}

/**
 * A window's extension context. Windows share the desktop's global state and secrets. `api` is how this
 * run of VS Code treats the remoteAgentHost proposal: `enabled` through argv.json, `disabled`, or
 * `finalized`, when every extension may use it but VS Code no longer lists it among the extension's
 * proposals.
 */
function context({ api = "enabled", stores = new Map(), workspace = `workspace-${count++}`, machine = "global" } = {}) {
  state.proposalAllowed = api !== "disabled";
  const proposals = api === "enabled" ? ["remoteAgentHost"] : [];
  return {
    stores,
    subscriptions: [],
    // The extension's storage on the machine the workspace is on.
    globalStorageUri: Uri.file(path.join(root, machine)),
    extensionUri: Uri.file(path.resolve(__dirname, "..")),
    globalState: memento(stores, "global:"),
    workspaceState: memento(stores, `${workspace}:`),
    secrets: {
      get: async (key) => stores.get(`secret:${key}`),
      store: async (key, value) => void stores.set(`secret:${key}`, value),
      delete: async (key) => void stores.delete(`secret:${key}`),
    },
    asAbsolutePath: (file) => path.resolve(file),
    extension: { id: ID, packageJSON: { version: "0.0.0-test", enabledApiProposals: proposals } },
  };
}

/** Commands queue behind startup work, so running one waits for Pi to restore. */
const settle = () => run("showDiagnostics");

async function until(condition) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("timed out");
}
const modals = () => state.messages.filter(({ options }) => options?.modal).map(({ text }) => text);

beforeEach(async () => {
  fake.reset();
  hosts.length = 0;
  await fs.rm(desktop, { recursive: true, force: true });
  await fs.mkdir(path.join(desktop, "User"), { recursive: true });
  await fs.mkdir(path.dirname(argv), { recursive: true });
  await fs.writeFile(path.join(desktop, "User", "settings.json"), "{}");
  await fs.writeFile(argv, ARGV);
});
afterEach(() => extension.deactivate());

test("activation leaves the output channel unopened until Pi has something to log", async (t) => {
  vscode.workspace.workspaceFolders = [await folder("idle")];
  const createOutputChannel = t.mock.method(vscode.window, "createOutputChannel");
  extension.activate(context());
  await run("openDashboard");
  assert.equal(createOutputChannel.mock.callCount(), 0);

  await settle();
  await settle();
  assert.equal(createOutputChannel.mock.callCount(), 1);
});

test(
  "Pi's commands work when the Linux extension host returns no process report",
  { skip: process.platform !== "linux" },
  async (t) => {
    t.mock.method(process.report, "getReport", () => undefined);
    vscode.env.remoteName = "wsl";
    vscode.workspace.workspaceFolders = [await folder("no-process-report")];
    extension.activate(context());
    await run("openDashboard");
    assert.equal(state.panels.at(-1)?.title, "Pi Dashboard");
    assert.deepEqual(state.errors, []);
  },
);

test("without the proposed API, Set Up Chat lists Pi in argv.json, asks to quit VS Code, then carries on", async () => {
  const project = await folder("project");
  vscode.workspace.workspaceFolders = [project];
  const stores = new Map();
  extension.activate(context({ api: "disabled", stores, workspace: "first" }));
  assert.deepEqual(state.messages, []);
  assert.equal(status.visible, true);
  assert.equal(status.command, "piAgent.openDashboard");

  await run("setUp");
  assert.deepEqual(modals(), ["Let Pi add itself to Chat?", "Quit VS Code to finish enabling Pi."]);
  const edited = await fs.readFile(argv, "utf8");
  assert.deepEqual(parse(edited)["enable-proposed-api"], [ID]);
  assert(edited.startsWith('// VS Code reads this when it starts.\n{\n\t"enable-crash-reporter": true,'));
  assert.deepEqual(state.executed, ["workbench.action.configureRuntimeArguments", "workbench.action.quit"]);
  assert.deepEqual(tabs, [], "argv.json closes again");
  assert.deepEqual([hosts, state.registered, state.errors], [[], [], []]);
  assert.equal(status.text, "$(pi-logo) $(debug-restart)");

  // Until VS Code restarts, Set Up Chat only asks to quit.
  state.answer = () => undefined;
  await run("setUp");
  assert.deepEqual(modals().slice(2), ["Quit VS Code to finish enabling Pi."]);
  assert.equal(await fs.readFile(argv, "utf8"), edited);
  assert.equal(state.executed.filter((id) => id === "workbench.action.quit").length, 1);
  await extension.deactivate();

  // After VS Code restarts with the API, another workspace's window doesn't set up Pi by itself...
  state.answer = (_kind, _text, options, actions) => (options?.modal ? actions[0] : undefined);
  vscode.workspace.workspaceFolders = [await folder("other")];
  extension.activate(context({ stores, workspace: "other" }));
  await settle();
  await extension.deactivate();
  assert.equal(hosts.length, 0);

  // ...but the one that enabled it finishes setting up.
  vscode.workspace.workspaceFolders = [project];
  extension.activate(context({ stores, workspace: "first" }));
  await settle();
  assert.deepEqual(state.errors, []);
  assert.equal(hosts.length, 1);
  assert.deepEqual(state.registered, [{ name: "project", address: "127.0.0.1:31415", connectionToken: TOKEN }]);
  assert.equal(stores.get("global:pi.resumeSetup"), undefined, "setup resumes once");
});

test("a workspace that used Pi says why Pi isn't in Chat; an old VS Code can't run Pi", async () => {
  vscode.workspace.workspaceFolders = [await folder("project")];
  const window = context({ api: "disabled", workspace: "used" });
  window.stores.set("used:pi.workspace", { active: true });
  extension.activate(window);
  await settle();
  assert(!state.messages.some(({ text }) => text.includes("remoteAgentHost")));
  assert.match(status.tooltip, /enables its remoteAgentHost API for Pi/);
  assert.equal(status.text, "$(pi-logo) $(warning)");
  assert.equal(hosts.length, 0);

  await extension.deactivate();

  delete vscode.chat.registerRemoteAgentHost;
  extension.activate(context());
  await run("setUp");
  assert.match(state.errors.at(-1), /can't add Pi to Chat. Update VS Code/);
  assert.equal(await fs.readFile(argv, "utf8"), ARGV);
});

test("once VS Code finalizes the API, Pi uses it without argv.json", async () => {
  vscode.workspace.workspaceFolders = [await folder("project")];
  extension.activate(context({ api: "finalized" }));
  await run("setUp");
  assert.deepEqual(state.errors, []);
  assert(!modals().includes("Let Pi add itself to Chat?"));
  assert.equal(await fs.readFile(argv, "utf8"), ARGV);
  assert.deepEqual(state.registered, [{ name: "project", address: "127.0.0.1:31415", connectionToken: TOKEN }]);
});

test("Set Up Chat starts the workspace's host and adds it to this window's Chat only", async (t) => {
  const project = await folder("project");
  vscode.workspace.workspaceFolders = [project];
  const profile = path.join(desktop, "User", ".pi-vscode-agent", "profile");
  await fs.mkdir(profile, { recursive: true });
  await fs.writeFile(path.join(profile, "settings.json"), '{"defaultModel":"desktop"}');
  const window = context();
  extension.activate(window);
  await run("setUp");
  assert.deepEqual(state.errors, []);
  assert.equal(hosts.length, 1);
  const [{ workspace, options }] = hosts;
  assert.equal(workspace.identity, project.uri.toString());
  assert.equal(workspace.cwd, project.uri.fsPath);
  assert.equal(typeof options.profile.read, "function", "the managed profile's sign-ins come from VS Code");
  assert.equal(options.remote, false);
  assert.equal(options.port, undefined);
  assert.deepEqual(state.registered, [{ name: "project", address: "127.0.0.1:31415", connectionToken: TOKEN }]);
  assert.equal(
    await fs.readFile(path.join(root, "global", "profile", "settings.json"), "utf8"),
    '{"defaultModel":"desktop"}',
  );
  assert.deepEqual(tabs, [], "User Settings close again after Pi finds its desktop folder");
  assert.equal(status.text, "$(pi-logo)");
  assert.equal(state.contexts.get("piAgent.connected"), true);

  await run("setUp");
  assert.equal(hosts.length, 1);
  assert.equal(state.registered.length, 1);
  assert.match(status.tooltip, /Select Pi \[project\] in the agent picker/);
  assert.deepEqual(state.messages, []);
  assert.deepEqual(state.progress, []);

  await extension.deactivate();
  assert.deepEqual(state.registered, [], "the host leaves Chat with its window");
  assert.equal(hosts[0].stopped, true);

  // Reopening the workspace brings Pi back without asking anything or rewriting preferences.
  const shown = state.messages.length;
  const update = t.mock.method(window.workspaceState, "update");
  extension.activate(window);
  await until(() => state.contexts.get("piAgent.connected"));
  assert.equal(hosts.length, 2);
  assert.equal(state.registered.length, 1);
  assert.deepEqual(state.errors, []);
  assert.equal(state.messages.length, shown);
  assert.deepEqual(state.progress, []);
  assert.equal(update.mock.callCount(), 0);
  assert.equal(state.executed.filter((id) => id === "workbench.action.openApplicationSettingsJson").length, 1);
});

test("Restart Host refreshes the desktop profile tree on SSH without touching host-local state", async () => {
  vscode.env.remoteName = "ssh-remote";
  vscode.env.asExternalUri = async () => Uri.parse("http://localhost:32416/");
  vscode.workspace.workspaceFolders = [await folder("ssh-profile")];
  const source = path.join(desktop, "User", ".pi-vscode-agent", "profile");
  const destination = path.join(root, "ssh-profile-host", "profile");
  async function write(dir, file, data) {
    const target = path.join(dir, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, data);
  }
  const binary = Buffer.from([0, 255, 42]);
  await write(source, "skills/scout/SKILL.md", "Use the asset.");
  await write(source, "skills/scout/assets/input.bin", binary);
  await write(source, "extensions/example.ts", "export default () => {};");
  await write(source, "agents/scout.md", "Scout the codebase.");
  await write(source, "auth.json", "private");
  await write(source, "mcp-auth.json", "private");
  await write(source, "sessions/session.jsonl", "private");
  await write(source, "extensions/deps/node_modules/example/index.js", "desktop dependency");
  await write(destination, "settings.json", '{"old":true}');
  await write(destination, "npm/node_modules/example/index.js", "host dependency");
  await write(destination, "extensions/host-only.ts", "host file");

  extension.activate(context({ machine: "ssh-profile-host" }));
  await run("setUp");
  assert.deepEqual(state.errors, []);
  assert.equal(hosts.length, 1);
  assert.deepEqual(await fs.readFile(path.join(destination, "skills/scout/assets/input.bin")), binary);
  assert.equal(await fs.readFile(path.join(destination, "extensions/example.ts"), "utf8"), "export default () => {};");
  assert.equal(await fs.readFile(path.join(destination, "agents/scout.md"), "utf8"), "Scout the codebase.");
  for (const missing of ["auth.json", "mcp-auth.json", "sessions", "extensions/deps/node_modules", "settings.json"])
    await assert.rejects(fs.stat(path.join(destination, missing)), { code: "ENOENT" });

  await fs.rm(path.join(source, "skills/scout"), { recursive: true });
  await fs.rm(path.join(source, "extensions/example.ts"));
  await write(source, "AGENTS.md", "Global instructions.");
  await write(source, "agents/scout.md", "Scout and report.");
  await run("restartHost");
  assert.deepEqual(state.errors, []);
  assert.equal(hosts.length, 2);
  assert.equal(await fs.readFile(path.join(destination, "AGENTS.md"), "utf8"), "Global instructions.");
  assert.equal(await fs.readFile(path.join(destination, "agents/scout.md"), "utf8"), "Scout and report.");
  await assert.rejects(fs.stat(path.join(destination, "skills/scout")), { code: "ENOENT" });
  await assert.rejects(fs.stat(path.join(destination, "extensions/example.ts")), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(destination, "extensions/host-only.ts"), "utf8"), "host file");
  assert.equal(
    await fs.readFile(path.join(destination, "npm/node_modules/example/index.js"), "utf8"),
    "host dependency",
  );
});

async function openProfile() {
  await run("editProfile");
  const panel = state.panels.at(-1);
  assert(panel.messages.at(-1).profileFocus > 0);
  return panel;
}

async function dashboardAction(panel, action) {
  const before = panel.messages.length;
  panel.receive({ type: "action", action });
  await until(() => panel.messages.length > before && !panel.messages.at(-1).busy);
}

test("Edit Profile focuses inline configuration with import inside it and no file shortcuts", async () => {
  vscode.workspace.workspaceFolders = [await folder("profile-ui")];
  extension.activate(context());
  const panel = await openProfile();
  const [, profile] = panel.webview.html.match(/<section aria-labelledby="profile-heading">([\s\S]*?)<\/section>/);
  const [signIns, edit] = profile.split('<div id="profile-editor"');
  assert.match(signIns, /<h2 id="profile-heading" tabindex="-1">Profile<\/h2>/);
  assert.deepEqual(
    Array.from(signIns.matchAll(/data-action="([^"]+)"/g), ([, action]) => action),
    ["signIn", "signOut"],
  );
  assert.deepEqual(
    Array.from(edit.matchAll(/data-action="([^"]+)"/g), ([, action]) => action),
    ["chooseProfileFolder", "revealManagedProfile", "importProfile", "openHostProfile"],
  );
  assert.doesNotMatch(profile, /<dialog\b|settings\.json|models\.json/);
  assert.match(edit, /<input id="profile-directory"/);
  assert.match(edit, /<h3>Managed profile<\/h3>/);
  assert.match(edit, /<h3>Host profile<\/h3>/);
  assert.equal(await openProfile(), panel);
  assert.equal(panel.messages.at(-1).profileFocus, 2);
  assert.deepEqual(state.errors, []);
});

test("profile actions distinguish the original on the desktop from the copy on SSH", async (t) => {
  vscode.env.remoteName = "ssh-remote";
  const execute = t.mock.method(vscode.commands, "executeCommand");
  const window = context({ machine: "ssh" });
  const copy = Uri.joinPath(window.globalStorageUri, "profile");
  await fs.mkdir(copy.fsPath, { recursive: true });
  extension.activate(window);
  const panel = await openProfile();

  await dashboardAction(panel, "revealManagedProfile");
  await dashboardAction(panel, "openHostProfile");

  const source = Uri.joinPath(Uri.parse(DESKTOP_FOLDER), "profile");
  assert.deepEqual(execute.mock.calls.find(({ arguments: [id] }) => id === "revealFileInOS")?.arguments, [
    "revealFileInOS",
    source,
  ]);
  assert.deepEqual(execute.mock.calls.find(({ arguments: [id] }) => id === "vscode.openFolder")?.arguments, [
    "vscode.openFolder",
    copy,
    { forceNewWindow: true },
  ]);
  assert((await fs.stat(source.fsPath)).isDirectory());
  assert.deepEqual(state.errors, []);
});

test("choosing a profile directory on WSL fills the field without saving until asked", async (t) => {
  vscode.env.remoteName = "wsl";
  const source = (await folder("wsl-profile")).uri;
  const pick = t.mock.method(vscode.window, "showOpenDialog", async () => [source]);
  extension.activate(context());
  const panel = await openProfile();

  await dashboardAction(panel, "chooseProfileFolder");
  assert.equal(
    pick.mock.calls[0].arguments[0].defaultUri.toString(),
    Uri.file(path.join(os.homedir(), ".pi", "agent")).toString(),
  );
  assert.deepEqual(
    panel.messages.find(({ type }) => type === "profilePath"),
    { type: "profilePath", path: source.fsPath },
  );
  assert(!state.settings.has("piAgent.profileDirectory"));
  panel.receive({ type: "profile", value: source.fsPath });
  await until(() => panel.messages.at(-1).profile === source.fsPath && !panel.messages.at(-1).busy);
  assert.equal(state.settings.get("piAgent.profileDirectory"), source.fsPath);
  assert(!state.workspaceSettings.has("piAgent.profileDirectory"));
});

test("import copies host settings to the managed profile without changing the configured profile", async (t) => {
  vscode.env.remoteName = "ssh-remote";
  const source = (await folder("ssh-import")).uri;
  await fs.writeFile(path.join(source.fsPath, "settings.json"), '{"defaultModel":"from-host"}');
  state.settings.set("piAgent.profileDirectory", source.fsPath);
  const pick = t.mock.method(vscode.window, "showOpenDialog", async () => [source]);
  extension.activate(context());
  const panel = await openProfile();

  await dashboardAction(panel, "importProfile");
  assert.equal(pick.mock.calls[0].arguments[0].defaultUri.toString(), source.toString());
  const settings = Uri.joinPath(Uri.parse(DESKTOP_FOLDER), "profile", "settings.json");
  assert.equal(await fs.readFile(settings.fsPath, "utf8"), '{"defaultModel":"from-host"}');
  assert.equal(state.settings.get("piAgent.profileDirectory"), source.fsPath);
  assert.match(state.messages.at(-1).text, /into the managed profile/);
  assert.deepEqual(state.errors, []);
});

test("a WSL profile picker doesn't accept a folder on the desktop", async (t) => {
  vscode.env.remoteName = "wsl";
  t.mock.method(vscode.window, "showOpenDialog", async () => [Uri.parse("vscode-local:///desktop/profile")]);
  extension.activate(context());
  const panel = await openProfile();

  await dashboardAction(panel, "chooseProfileFolder");

  assert.equal(panel.messages.at(-1).feedback.scope, "profile");
  assert.match(panel.messages.at(-1).feedback.text, /folder on the current host/);
  assert(!panel.messages.some(({ type }) => type === "profilePath"));
  assert(!state.settings.has("piAgent.profileDirectory"));
});

test("import refuses the managed host copy before asking to replace sign-ins", async (t) => {
  vscode.env.remoteName = "ssh-remote";
  const window = context({ machine: "self-import" });
  const source = Uri.joinPath(window.globalStorageUri, "profile");
  await fs.mkdir(source.fsPath, { recursive: true });
  t.mock.method(vscode.window, "showOpenDialog", async () => [source]);
  extension.activate(window);

  await dashboardAction(await openProfile(), "importProfile");

  assert.match(state.errors.at(-1), /not the managed profile or its host copy/);
  assert(!state.messages.some(({ options }) => options?.modal));
});

test("sign out from a custom profile uses Pi's logout command on this host", async (t) => {
  vscode.env.remoteName = "ssh-remote";
  const custom = (await folder("custom-logout")).uri.fsPath;
  await fs.writeFile(path.join(custom, "auth.json"), '{"example":{"type":"api_key","key":"fixture"}}');
  state.settings.set("piAgent.profileDirectory", custom);
  const logout = t.mock.method(runtime.Runtime.prototype, "logout", async () => {});
  state.pick = async (providers) => providers[0];
  extension.activate(context());
  const panel = await openProfile();

  await dashboardAction(panel, "signOut");

  assert.deepEqual(logout.mock.calls[0].arguments.slice(0, 3), [process.execPath, custom, "example"]);
  assert.match(state.messages.at(-1).text, /Pi signed out of example/);
  assert.deepEqual(state.errors, []);
});

test("startup without models points to Sign In in the status bar without a toast", async () => {
  vscode.workspace.workspaceFolders = [await folder("no-models")];
  state.modelCount = 0;
  const window = context({ workspace: "no-models" });
  window.stores.set("no-models:pi.workspace", { active: true });
  window.stores.set("global:pi.desktopFolder", DESKTOP_FOLDER);
  extension.activate(window);
  await until(() => state.contexts.get("piAgent.connected"));
  assert.equal(status.command, "piAgent.openDashboard");
  assert.match(status.tooltip, /Pi has no models/);
  assert.deepEqual([state.messages, state.progress], [[], []]);
});

test("the status item opens one dashboard, with live status and the existing commands", async () => {
  vscode.workspace.workspaceFolders = [await folder("dashboard")];
  extension.activate(context());
  assert.deepEqual(state.panels, []);
  await vscode.commands.executeCommand(status.command);
  const [panel] = state.panels;
  assert.equal(panel.title, "Pi Dashboard");
  assert.equal(panel.options.enableScripts, true);
  assert.deepEqual(
    panel.options.localResourceRoots.map((uri) => path.basename(uri.fsPath)),
    ["assets"],
  );
  assert.match(panel.webview.html, /default-src 'none'/);
  const [, nonce] = panel.webview.html.match(/script-src 'nonce-([^']+)'/);
  assert(panel.webview.html.includes(`nonce="${nonce}"`));
  const sectionActions = (section) => {
    const [, body] = panel.webview.html.match(
      new RegExp(`<section aria-labelledby="${section}-heading">([\\s\\S]*?)</section>`),
    );
    return Array.from(body.matchAll(/data-action="([^"]+)"/g), ([, action]) => action);
  };
  assert.deepEqual(sectionActions("host"), ["openChat", "restartHost"]);
  assert.deepEqual(sectionActions("workspace"), ["setUp", "setUpAgents", "configurePorts"]);
  assert.deepEqual(sectionActions("maintenance"), [
    "showDiagnostics",
    "reinstallRuntime",
    "deleteSession",
    "disconnect",
  ]);
  assert.doesNotMatch(panel.webview.html, /<details\b/);
  await run("openDashboard");
  assert.equal(state.panels.length, 1);
  assert.equal(panel.reveals, 1);

  panel.receive({ type: "ready" });
  const latest = () => panel.messages.at(-1);
  assert.equal(latest().primary.action, "setUp");
  assert(!latest().actions.includes("deleteSession"));
  panel.receive({ type: "action", action: "workbench.action.quit" });
  assert.equal(latest().feedback.scope, "action");
  assert(latest().feedback.error);
  assert(!state.executed.includes("workbench.action.quit"));

  state.modelCount = 0;
  panel.receive({ type: "action", action: "setUp" });
  await until(() => latest().primary?.action === "signIn" && !latest().busy);
  assert.equal(latest().label, "Sign-in needed");
  assert(panel.messages.some(({ label }) => label === "Starting"));
  assert(latest().actions.includes("deleteSession"));
  assert(!JSON.stringify(panel.messages).includes(TOKEN));
  state.modelCount = 2;
  panel.receive({ type: "action", action: "restartHost" });
  await until(() => latest().primary?.action === "openChat" && !latest().busy);
  assert.equal(latest().label, "Running");
  panel.dispose();
  await run("openDashboard");
  assert.equal(state.panels.length, 2);
});

test("inline settings keep the running profile separate from a pending change", async (t) => {
  vscode.workspace.workspaceFolders = [await folder("settings")];
  const execute = t.mock.method(vscode.commands, "executeCommand");
  state.settings.set("piAgent.autoStart", false);
  extension.activate(context());
  await run("setUp");
  await run("openDashboard");
  const [panel] = state.panels;
  panel.receive({ type: "ready" });
  const latest = () => panel.messages.at(-1);
  assert.equal(latest().autoStart, "inherit");
  assert.equal(latest().inheritedAutoStart, false);
  panel.receive({ type: "autoStart", value: "on" });
  await until(() => latest().autoStart === "on" && !latest().busy);
  assert.equal(latest().feedback.scope, "autoStart");
  assert.equal(state.workspaceSettings.get("piAgent.autoStart"), true);
  assert.equal(state.settings.get("piAgent.autoStart"), false);
  panel.receive({ type: "autoStart", value: "inherit" });
  await until(() => latest().autoStart === "inherit" && !latest().busy);
  assert(!state.workspaceSettings.has("piAgent.autoStart"));

  panel.receive({ type: "profile", value: "relative/pi-profile" });
  assert.equal(latest().feedback.scope, "profile");
  assert.match(latest().feedback.text, /absolute path/);
  assert(!state.settings.has("piAgent.profileDirectory"));
  const custom = path.join(root, "custom-pi-profile");
  panel.receive({ type: "profile", value: ` ${custom} ` });
  await until(() => latest().profile === custom && !latest().busy);
  assert.equal(state.settings.get("piAgent.profileDirectory"), custom);
  assert(latest().profilePending);
  assert(latest().actions.includes("signOut"));
  assert.equal(latest().hostProfile, undefined, "the running host still uses the managed copy");
  assert.deepEqual(state.messages, [], "restart guidance stays in the dashboard");
  await dashboardAction(panel, "openHostProfile");
  const open = execute.mock.calls.find(({ arguments: [id] }) => id === "vscode.openFolder");
  assert.deepEqual(open?.arguments, [
    "vscode.openFolder",
    Uri.file(path.join(root, "global", "profile")),
    { forceNewWindow: true },
  ]);
  panel.receive({ type: "profile", value: "" });
  await until(() => latest().profile === "" && !latest().busy);
  assert.equal(latest().profilePending, false);
  assert.equal(hosts.length, 1);
});

test("automatic startup does not ask to reinstall a missing runtime", async (t) => {
  vscode.workspace.workspaceFolders = [await folder("runtime-missing")];
  const window = context({ workspace: "runtime-missing" });
  window.stores.set("runtime-missing:pi.workspace", { active: true });
  t.mock.method(runtime.Runtime.prototype, "installed", async () => false);
  extension.activate(window);
  await settle();
  assert.deepEqual(modals(), []);
  assert.deepEqual([hosts, state.errors, state.progress], [[], [], []]);
  assert.match(status.tooltip, /runtime isn't installed/);
});

test("setup asks before downloading Node.js and installs Pi with the private npm", async (t) => {
  vscode.workspace.workspaceFolders = [await folder("managed-node")];
  const window = context({ workspace: "managed-node" });
  const managed = ManagedNode.forHost(window.globalStorageUri.fsPath);
  if (!managed) return t.skip("no managed Node distribution for this host");
  const tools = {
    node: path.join(managed.directory, "node-fixture"),
    npm: path.join(managed.directory, "npm-fixture"),
  };
  let installed = false;
  t.mock.method(runtime.Runtime.prototype, "installed", async () => installed);
  t.mock.method(runtime.Runtime.prototype, "resolveNode", async (withNpm) => {
    assert.equal(withNpm, !installed);
    return installed ? tools : undefined;
  });
  t.mock.method(ManagedNode.prototype, "canInstall", async () => true);
  const download = t.mock.method(ManagedNode.prototype, "install", async () => tools);
  const install = t.mock.method(runtime.Runtime.prototype, "install", async (selected) => {
    assert.equal(selected, tools);
    installed = true;
  });
  extension.activate(window);
  state.answer = () => undefined;
  await run("setUp");
  assert.deepEqual(modals(), ["Install Pi in this environment?"]);
  const notice = state.messages.find(({ options }) => options?.modal);
  assert(notice.options.detail.includes(`Node.js ${MANAGED_NODE_VERSION} and npm will be downloaded`));
  assert(notice.options.detail.includes(managed.directory));
  assert.equal(download.mock.callCount(), 0);
  assert.equal(install.mock.callCount(), 0);
  assert.equal(hosts.length, 0);

  state.answer = (_kind, _text, options, actions) => (options?.modal ? actions[0] : undefined);
  await run("setUp");
  assert.deepEqual(state.errors, []);
  assert.equal(download.mock.callCount(), 1);
  assert.equal(install.mock.callCount(), 1);
  assert.equal(hosts.at(-1).options.node, tools.node);
  assert.equal(state.progress.at(-1).title, "Installing Node.js and Pi…");
  await run("restartHost");
  assert.equal(download.mock.callCount(), 1, "restarting uses the cached tools");
  assert.equal(hosts.at(-1).options.node, tools.node);
});

test("automatic startup never downloads a missing Node.js; Restart Host can install just Node.js", async (t) => {
  vscode.workspace.workspaceFolders = [await folder("node-missing")];
  const window = context({ workspace: "node-missing" });
  if (!ManagedNode.forHost(window.globalStorageUri.fsPath)) return t.skip("no managed Node distribution for this host");
  window.stores.set("node-missing:pi.workspace", { active: true });
  t.mock.method(runtime.Runtime.prototype, "resolveNode", async () => undefined);
  t.mock.method(ManagedNode.prototype, "canInstall", async () => true);
  const download = t.mock.method(ManagedNode.prototype, "install", async () => ({ node: process.execPath }));
  const install = t.mock.method(runtime.Runtime.prototype, "install", async () =>
    assert.fail("Pi is already installed"),
  );
  extension.activate(window);
  await settle();
  assert.deepEqual(modals(), []);
  assert.deepEqual([hosts, state.errors, state.progress], [[], [], []]);
  assert.equal(download.mock.callCount(), 0);
  assert.match(status.tooltip, /Node.js is missing/);

  await run("restartHost");
  assert.deepEqual(modals(), ["Install Node.js for Pi in this environment?"]);
  assert.equal(download.mock.callCount(), 1);
  assert.equal(install.mock.callCount(), 0);
  assert.equal(hosts.length, 1);
  assert.equal(state.progress.at(-1).title, "Installing Node.js…");
});

test("every workspace is its own: a folder, its .code-workspace, the same path in a container", async () => {
  // A remote window's extensions see `file:` URIs on the remote machine, which keeps its own Pi storage.
  const project = await folder("project");
  const setUp = async (window) => {
    extension.activate(window);
    await run("setUp");
    await extension.deactivate();
    assert.deepEqual(state.errors, []);
    return hosts.at(-1);
  };
  const stores = new Map();
  vscode.workspace.workspaceFolders = [project];
  const alone = await setUp(context({ stores }));
  const again = await setUp(context({ stores }));

  vscode.workspace.workspaceFile = Uri.file(path.join(root, "Project Workspace.code-workspace"));
  const inFile = await setUp(context({ stores }));
  assert.equal(state.registered.length, 0);

  vscode.workspace.workspaceFile = undefined;
  vscode.env.remoteName = "dev-container";
  vscode.env.asExternalUri = async () => Uri.parse("http://localhost:32416/");
  vscode.workspace.workspaceFolders = [project];
  extension.activate(context({ stores, machine: "container" }));
  await run("setUp");
  const inContainer = hosts.at(-1);
  assert.deepEqual(state.registered, [{ name: "project", address: "localhost:32416", connectionToken: TOKEN }]);
  assert.equal(inContainer.options.remote, true);

  assert.equal(again.workspace.directory, alone.workspace.directory);
  assert.equal(new Set([alone, inFile, inContainer].map(({ workspace }) => workspace.directory)).size, 3);
  assert.deepEqual(
    [alone, inFile, inContainer].map(({ workspace }) => workspace.identity),
    [
      project.uri.toString(),
      vscode.Uri.file(path.join(root, "Project Workspace.code-workspace")).toString(),
      project.uri.toString(),
    ],
  );
  assert.equal(new Set([alone, inFile, inContainer].map(({ workspace }) => workspace.cwd)).size, 1);
});

test("a multi-root workspace starts chats in the folder the person picks; an untitled one must be saved", async () => {
  const first = await folder("first");
  const chosen = await folder("chosen");
  vscode.workspace.workspaceFolders = [first, chosen];
  vscode.workspace.workspaceFile = Uri.file(path.join(root, "repos.code-workspace"));
  state.pick = async (items) => items.find((item) => item.folder === chosen);
  const window = context({ workspace: "multi" });
  extension.activate(window);
  await run("setUp");
  assert.deepEqual(state.errors, []);
  assert.equal(hosts.at(-1).workspace.cwd, chosen.uri.fsPath);
  assert.equal(state.registered.at(-1).name, "repos");
  assert.equal(window.stores.get("multi:pi.workspace").folder, chosen.uri.toString());
  await extension.deactivate();

  vscode.workspace.workspaceFile = new Uri({ scheme: "untitled", path: "Untitled-1" });
  extension.activate(context());
  await run("setUp");
  assert.match(state.errors.at(-1), /Save this workspace/);
  assert.equal(hosts.length, 1);
});

test("automatic forwarding requests the Pi label and uses VS Code's assigned local port", async (t) => {
  vscode.env.remoteName = "wsl";
  vscode.workspace.workspaceFolders = [await folder("labeled-forward")];
  const open = t.mock.method(vscode.workspace, "openTunnel", async ({ remoteAddress }) => ({
    remoteAddress,
    localAddress: { host: "localhost", port: 32415 },
    privacy: "private",
  }));
  const fallback = t.mock.method(vscode.env, "asExternalUri");
  extension.activate(context());

  await run("setUp");

  assert.deepEqual(
    open.mock.calls.map(({ arguments: args }) => args),
    [[{ remoteAddress: { host: "127.0.0.1", port: 31415 }, label: "Pi AHP", privacy: "private" }]],
  );
  assert.equal(fallback.mock.callCount(), 0);
  assert.deepEqual(state.registered, [{ name: "labeled-forward", address: "localhost:32415", connectionToken: TOKEN }]);
  assert.deepEqual(state.errors, []);
});

test("automatic forwarding refuses a public tunnel without reusing it through the URI resolver", async (t) => {
  vscode.env.remoteName = "ssh-remote";
  vscode.workspace.workspaceFolders = [await folder("public-forward")];
  t.mock.method(vscode.workspace, "openTunnel", async ({ remoteAddress }) => ({
    remoteAddress,
    localAddress: "localhost:32415",
    privacy: "public",
  }));
  const fallback = t.mock.method(vscode.env, "asExternalUri");
  extension.activate(context());

  await run("setUp");

  assert.equal(fallback.mock.callCount(), 0);
  assert.deepEqual(state.registered, []);
  assert.match(state.errors.at(-1), /port forward isn't private/);
  assert.equal(hosts[0].stopped, true);
});

test("a remote window whose forward can't be restored stays out of Chat and stops its host", async () => {
  vscode.env.remoteName = "ssh-remote";
  vscode.workspace.workspaceFolders = [await folder("ssh-project")];
  // VS Code echoing the remote address back means it didn't forward the port.
  vscode.env.asExternalUri = async (uri) => uri;
  const window = context({ workspace: "ssh" });
  window.stores.set("ssh:pi.workspace", { active: true });
  window.stores.set("global:pi.desktopFolder", DESKTOP_FOLDER);
  extension.activate(window);
  await settle();
  assert.deepEqual(state.errors, []);
  assert.match(status.tooltip, /couldn't restore a private forward for port 31415/);
  assert.deepEqual(state.progress, [], "automatic forwarding is quiet too");
  assert.deepEqual(state.registered, []);
  assert.equal(hosts.at(-1).stopped, true);
  assert.equal(hosts.at(-1).options.remote, true);
});

test("Agents gets the window's address and token; its host list stays out of Settings Sync", async () => {
  vscode.workspace.workspaceFolders = [await folder("project")];
  state.settings.set("settingsSync.ignoredSettings", ["some.setting"]);
  const window = context({ workspace: "agents" });
  extension.activate(window);
  await run("setUpAgents");
  assert.deepEqual(state.errors, []);
  const url = new URL(state.clipboard);
  assert.equal(url.host, "127.0.0.1:31415");
  assert.equal(url.searchParams.get("tkn"), TOKEN);
  assert.deepEqual(state.settings.get("settingsSync.ignoredSettings"), ["some.setting", "chat.remoteAgentHosts"]);
  assert(state.executed.includes("workbench.action.openAgentsWindow"));
  assert.equal(window.stores.get("agents:pi.workspace").agentsAddress, "127.0.0.1:31415");
});

test("a saved Agents link that no longer matches the host is flagged without a startup popup", async () => {
  vscode.workspace.workspaceFolders = [await folder("project")];
  const window = context({ workspace: "old-agents-link" });
  window.stores.set("old-agents-link:pi.workspace", { active: true, agentsAddress: "127.0.0.1:32415" });
  window.stores.set("global:pi.desktopFolder", DESKTOP_FOLDER);
  extension.activate(window);
  await until(() => state.contexts.get("piAgent.connected"));
  assert.match(status.tooltip, /saved Agents link is out of date/);
  assert.deepEqual([state.messages, state.progress], [[], []]);
});

test("Disconnect stops Pi and forgets its token, but keeps the workspace's chats", async () => {
  vscode.workspace.workspaceFolders = [await folder("project")];
  const window = context({ workspace: "leaving" });
  extension.activate(window);
  await run("setUp");
  const { workspace } = hosts[0];
  const chat = path.join(workspace.history, "sessions", "chat.jsonl");
  await fs.mkdir(path.dirname(chat), { recursive: true });
  await fs.writeFile(chat, "{}\n");
  await fs.writeFile(path.join(workspace.directory, "connection.json"), JSON.stringify({ token: TOKEN, port: 31415 }));

  await run("disconnect");
  assert.deepEqual(state.errors, []);
  assert.deepEqual(state.registered, []);
  assert.equal(hosts[0].stopped, true);
  await assert.rejects(fs.stat(path.join(workspace.directory, "connection.json")), { code: "ENOENT" });
  await fs.stat(chat);
  assert.equal(window.stores.get("leaving:pi.workspace").active, false);
  assert.equal(status.visible, false);
  assert.equal(state.contexts.get("piAgent.enabled"), false);
});

test("Sign In puts a provider's credentials in VS Code's secret storage, not on the host", async () => {
  vscode.workspace.workspaceFolders = [await folder("project")];
  const window = context();
  extension.activate(window);
  await run("setUp");
  state.pick = async (items, options) =>
    items.find((item) => (options.title === "Sign in to Pi" ? item.provider?.id === "fixture-both" : item.apiKey));
  await run("signIn");
  const [login] = state.terminals;
  assert.deepEqual(login.shellArgs.slice(1), ["auth", "login", "fixture-both", "--api-key"]);
  const directory = login.env.PI_CODING_AGENT_DIR;
  assert(directory.startsWith(path.join(root, "global", "login-")));
  const credential = { type: "api_key", key: "signed-in" };
  await fs.writeFile(path.join(directory, "auth.json"), JSON.stringify({ "fixture-both": credential }));
  for (const listener of state.closeTerminal) listener(login.terminal);
  await until(async () => (await fs.stat(directory).catch(() => undefined)) === undefined);
  assert.deepEqual(JSON.parse(window.stores.get("secret:pi.credentials")).auth, { "fixture-both": credential });
  await assert.rejects(fs.stat(directory), { code: "ENOENT" });
  assert.deepEqual(JSON.parse(await hosts[0].options.profile.read(AbortSignal.timeout(1000))), {
    "fixture-both": credential,
  });

  state.pick = async () => undefined;
  await run("signIn");
  assert.equal(state.terminals.length, 1);
  const logins = (await fs.readdir(path.join(root, "global"))).filter((name) => name.startsWith("login-"));
  assert.deepEqual(logins, [], "a cancelled sign-in leaves no copy of the profile behind");
});

test("switching forwarding changes the address Chat uses, without restarting Pi", async () => {
  vscode.env.remoteName = "ssh-remote";
  vscode.env.asExternalUri = async () => Uri.parse("http://localhost:32415/");
  vscode.workspace.workspaceFolders = [await folder("project")];
  const window = context({ workspace: "forward" });
  extension.activate(window);
  await run("setUp");
  const addresses = () => state.registered.map(({ address }) => address);
  assert.deepEqual(addresses(), ["localhost:32415"]);
  const forwarding = (label) => {
    state.pick = async (items, options) =>
      items.find((item) => item.label === (options.title === "Configure Ports" ? "Port Forwarding" : label));
  };

  forwarding("Manual");
  state.input = async () => "40000";
  await run("configurePorts");
  assert.deepEqual(addresses(), ["127.0.0.1:40000"]);
  const saved = window.stores.get("forward:pi.workspace");
  assert.deepEqual([saved.manualListenerPort, saved.manualEditorPort], [31415, 40000]);

  forwarding("Automatic");
  await run("configurePorts");
  assert.deepEqual(addresses(), ["localhost:32415"]);
  assert.equal(window.stores.get("forward:pi.workspace").manualEditorPort, undefined);
  assert.deepEqual(state.errors, []);
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0].stopped, false);
});

test("a failed replacement registration keeps the original forward and host", async () => {
  vscode.env.remoteName = "ssh-remote";
  vscode.env.asExternalUri = async () => Uri.parse("http://localhost:32415/");
  vscode.workspace.workspaceFolders = [await folder("forward-failure")];
  const window = context({ workspace: "forward-failure" });
  extension.activate(window);
  await run("setUp");
  const original = vscode.chat.registerRemoteAgentHost;
  vscode.chat.registerRemoteAgentHost = (host) => {
    if (host.address === "127.0.0.1:40000") throw new Error("rejected replacement");
    return original(host);
  };
  state.pick = async (items) => items.find(({ label }) => label === "Port Forwarding" || label === "Manual");
  state.input = async () => "40000";
  await run("configurePorts");
  assert.equal(state.errors.length, 1);
  assert.deepEqual(state.registered, [{ name: "forward-failure", address: "localhost:32415", connectionToken: TOKEN }]);
  assert.equal(window.stores.get("forward-failure:pi.workspace").manualEditorPort, undefined);
  assert.equal(hosts[0].stopped, false);
});

test("a forward cannot reappear if the window invalidates it while saving the new registration", async () => {
  vscode.env.remoteName = "ssh-remote";
  vscode.env.asExternalUri = async () => Uri.parse("http://localhost:32415/");
  vscode.workspace.workspaceFolders = [await folder("forward-race")];
  const window = context({ workspace: "forward-race" });
  extension.activate(window);
  await run("setUp");
  const beforeSave = Promise.withResolvers();
  const finishSave = Promise.withResolvers();
  const update = window.workspaceState.update;
  window.workspaceState.update = async (key, value) => {
    if (value.manualEditorPort) {
      beforeSave.resolve();
      await finishSave.promise;
    }
    return update(key, value);
  };
  state.pick = async (items) => items.find(({ label }) => label === "Port Forwarding" || label === "Manual");
  state.input = async () => "40000";
  const changing = run("configurePorts");
  await beforeSave.promise;
  state.settings.set("remote.localPortHost", "allInterfaces");
  for (const listener of state.configurationListeners)
    listener({ affectsConfiguration: (key) => key === "remote.localPortHost" });
  finishSave.resolve();
  await changing;
  await until(() => hosts[0].stopped);
  assert.deepEqual(state.registered, []);
  assert.equal(state.contexts.get("piAgent.connected"), false);
  assert.equal(state.errors.length, 1);
  assert.match(state.errors[0], /Keep Pi's port private/);
});

test("piAgent.autoStart off leaves Pi stopped until the person starts it; a new profile offers a restart", async () => {
  vscode.workspace.workspaceFolders = [await folder("project")];
  const window = context({ workspace: "manual" });
  window.stores.set("manual:pi.workspace", { active: true });
  window.stores.set("global:pi.desktopFolder", DESKTOP_FOLDER);
  state.settings.set("piAgent.autoStart", false);
  extension.activate(window);
  await settle();
  assert.equal(hosts.length, 0);
  assert.equal(status.text, "$(pi-logo) $(debug-start)");

  await run("restartHost");
  assert.equal(hosts.length, 1);
  state.settings.set("piAgent.profileDirectory", path.join(root, "my-pi-profile"));
  for (const listener of state.configurationListeners)
    listener({ affectsConfiguration: (key) => key === "piAgent.profileDirectory" });
  await settle();
  assert.match(state.messages.at(-2).text, /previous profile until the host restarts/);
  assert.deepEqual(state.messages.at(-2).actions, ["Restart Host"]);
  assert.equal(hosts.length, 1, "Pi isn't restarted for the person");
  await run("restartHost");
  assert.equal(hosts.at(-1).options.profile, path.join(root, "my-pi-profile"));
});

test("Configure Ports pins the running port without restarting, and offers forwarding only on a remote", async () => {
  vscode.workspace.workspaceFolders = [await folder("project")];
  const window = context({ workspace: "ports" });
  extension.activate(window);
  await run("setUp");
  const offered = [];
  state.pick = async (items, options) => {
    offered.push(items.map(({ label }) => label));
    if (options.title === "Configure Ports") return items[0];
  };
  state.input = async (options) => options.value;
  await run("configurePorts");
  assert.equal(hosts.length, 1);
  assert.equal(window.stores.get("ports:pi.workspace").listenerPort, 31415);
  vscode.env.remoteName = "ssh-remote";
  state.input = async () => undefined;
  await run("configurePorts");
  assert.deepEqual(offered, [["Listener Port"], ["Listener Port", "Port Forwarding"]]);
});
