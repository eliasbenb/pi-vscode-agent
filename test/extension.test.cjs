const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { mkdir, mkdtemp, rm } = fs;
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");
const runtime = require("#/host/runtime");
const ahp = require("#/ahp/client");
const { Project } = require("#/host/project");
const { HOSTS_KEY, ENABLED_KEY, SYNC_KEY } = require("#/connection/registration");
const { AGENTS_HOSTS_KEY } = require("#/connection/agents-window");

test("Agents reuses the running host after a cancelled port change", async (t) => {
  const storage = await mkdtemp(path.join(os.tmpdir(), "pi-extension-test-"));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const uri = { scheme: "file", fsPath: storage, toString: () => pathToFileURL(storage).href };
  const fakeFolder = { name: "Project", uri };
  const unrelated = { name: "User host", address: "example.test:15100" };
  const settings = new Map([[HOSTS_KEY, [unrelated]]]);
  const commands = new Map();
  const stores = new Map();
  const secrets = new Map();
  const launched = [];
  const errors = [];
  const errorButtons = [];
  const terminals = [];
  let stopped = 0;
  let openedAgents = 0;
  let cancelInstall = false;
  let portPrompts = 0;
  let clipboard = "";
  const disposable = { dispose() {} };
  const configurationListeners = [];
  const defaults = new Map([
    [HOSTS_KEY, []],
    [ENABLED_KEY, true],
    [SYNC_KEY, []],
  ]);
  class FileSystemError extends Error {
    constructor(error) {
      super(error.message);
      this.code = error.code === "ENOENT" ? "FileNotFound" : error.code;
    }
  }
  const unwrap =
    (f) =>
    async (...args) => {
      try {
        return await f(...args);
      } catch (error) {
        throw new FileSystemError(error);
      }
    };
  const desktopUri = (fsPath) => ({ scheme: "vscode-userdata", path: fsPath, fsPath, toString: () => fsPath });
  const desktop = desktopUri(path.join(storage, "desktop", ".pi-vscode-agent"));
  const closeTerminal = [];
  const contexts = new Map();
  const status = {
    visible: false,
    show: () => (status.visible = true),
    hide: () => (status.visible = false),
    dispose() {},
  };
  const vscode = {
    FileSystemError,
    StatusBarAlignment: { Right: 2 },
    ThemeColor: class {
      constructor(id) {
        this.id = id;
      }
    },
    ConfigurationTarget: { Global: 1 },
    CancellationTokenSource: class {
      token = {};
      cancel() {}
      dispose() {}
    },
    QuickPickItemKind: { Separator: -1 },
    UIKind: { Desktop: 1 },
    Uri: {
      parse: (value) => ({ toString: () => value }),
      joinPath: (uri, ...parts) => desktopUri(path.join(uri.path, ...parts)),
    },
    ProgressLocation: { Notification: 1 },
    env: {
      uiKind: 1,
      clipboard: {
        async writeText(text) {
          clipboard = text;
        },
        async readText() {
          return clipboard;
        },
      },
    },
    workspace: {
      fs: {
        readFile: unwrap((uri) => fs.readFile(uri.path)),
        writeFile: unwrap((uri, data) => fs.writeFile(uri.path, data)),
        createDirectory: unwrap((uri) => fs.mkdir(uri.path, { recursive: true })),
        rename: unwrap((from, to) => fs.rename(from.path, to.path)),
        readDirectory: unwrap(async (uri) => (await fs.readdir(uri.path)).map((name) => [name, 1])),
        stat: unwrap(async (uri) => ({ mtime: (await fs.stat(uri.path)).mtimeMs })),
        delete: unwrap(async (uri, options) => {
          if (options?.recursive) return fs.rm(uri.path, { recursive: true });
          if ((await fs.stat(uri.path)).isDirectory()) return fs.rmdir(uri.path);
          await fs.unlink(uri.path);
        }),
      },
      isTrusted: true,
      workspaceFolders: [fakeFolder],
      onDidChangeWorkspaceFolders: () => disposable,
      onDidSaveTextDocument: () => disposable,
      onDidChangeConfiguration: (listener) => {
        configurationListeners.push(listener);
        return disposable;
      },
      getConfiguration: () => ({
        inspect: (key) => ({
          defaultValue: defaults.get(key),
          globalValue: settings.get(key),
          globalLocalValue: settings.get(key),
        }),
        get: (key) => settings.get(key) ?? defaults.get(key),
        async update(key, value, target) {
          assert.equal(target, 1);
          settings.set(key, value);
        },
      }),
    },
    window: {
      createOutputChannel: () => ({ ...disposable, appendLine() {}, show() {} }),
      showInputBox: async () => {
        portPrompts++;
        return "31416";
      },
      showQuickPick: async (items, options) => (options?.title === "Configure Ports" ? items[0] : undefined),
      createStatusBarItem: () => status,
      createTerminal: (options) => {
        terminals.push(options);
        options.terminal = { show() {} };
        return options.terminal;
      },
      onDidCloseTerminal: (listener) => {
        closeTerminal.push(listener);
        return disposable;
      },
      showInformationMessage: async (_message, options, firstAction) => (options?.modal ? firstAction : undefined),
      showWarningMessage: async (_message, options, firstAction) => (options?.modal ? firstAction : undefined),
      showErrorMessage: async (message, ...buttons) => {
        errors.push(message);
        errorButtons.push(buttons);
      },
      withProgress: async (_options, run) =>
        run({}, { onCancellationRequested: () => disposable, isCancellationRequested: cancelInstall }),
    },
    commands: {
      registerCommand(id, run) {
        commands.set(id, run);
        return disposable;
      },
      executeCommand: async (id, ...args) => {
        if (id === "setContext") return contexts.set(...args);
        assert.equal(id, "workbench.action.openAgentsWindow");
        openedAgents++;
      },
    },
  };
  t.mock.method(runtime, "findNode", async () => ({ node: process.execPath, version: process.version }));
  t.mock.method(runtime.Runtime.prototype, "installed", async () => true);
  const discover = t.mock.method(runtime.Runtime.prototype, "loginProviders", async () => [
    { id: "fixture-both", name: "Fixture Both", oauth: true, apiKey: true },
    { id: "fixture-oauth", name: "Fixture OAuth", oauth: true, apiKey: false },
  ]);
  const install = t.mock.method(runtime.Runtime.prototype, "install", async (_node, signal, beforeReplace) => {
    signal.throwIfAborted();
    await beforeReplace?.();
  });
  t.mock.method(ahp, "probe", async () => ({ defaultDirectory: uri.toString(), modelCount: 1 }));
  const directories = [];
  const projects = [];
  const connect = t.mock.method(Project.prototype, "connect", async function ({ port = 31415 }) {
    launched.push(port);
    directories.push(this.cwd);
    projects.push(this);
    return {
      port,
      token: "a".repeat(43),
      health: { defaultDirectory: pathToFileURL(this.cwd).href, modelCount: 1 },
      release: async () => {
        stopped++;
      },
    };
  });
  const load = Module._load;
  const hook = t.mock.method(Module, "_load", function (id, ...args) {
    return id === "vscode" ? vscode : Reflect.apply(load, this, [id, ...args]);
  });
  const extension = require("#/extension");
  const { DesktopSettings } = require("#/vscode/settings");
  t.mock.method(DesktopSettings, "open", async () => {
    let owned;
    const exclude = (key) => settings.set(SYNC_KEY, [...new Set([...(settings.get(SYNC_KEY) ?? []), key])]);
    return {
      shared: desktop,
      register: async (host) => {
        exclude(HOSTS_KEY);
        owned = host;
        settings.set(HOSTS_KEY, [...settings.get(HOSTS_KEY), host]);
        return host;
      },
      remove: async () => {
        settings.set(
          HOSTS_KEY,
          settings.get(HOSTS_KEY).filter((entry) => entry !== owned),
        );
      },
      renew: async () => {},
      assertCurrent: async () => {},
      excludeFromSync: async (key) => exclude(key),
      isExcluded: async (key) => settings.get(SYNC_KEY).includes(key),
    };
  });
  hook.mock.restore();
  const context = {
    subscriptions: [],
    globalStorageUri: uri,
    globalState: {
      get: (key) => stores.get(`global:${key}`),
      async update(key, value) {
        stores.set(`global:${key}`, value);
      },
    },
    storageUri: {
      scheme: "file",
      fsPath: path.join(storage, "workspaceStorage", "folder", "eliasbenb.pi-vscode-agent"),
    },
    asAbsolutePath: (filename) => path.resolve(filename),
    workspaceState: {
      get: (key) => stores.get(key),
      async update(key, value) {
        stores.set(key, value);
      },
    },
    secrets: {
      async get(key) {
        return secrets.get(key);
      },
      async store(key, value) {
        secrets.set(key, value);
      },
      async delete(key) {
        secrets.delete(key);
      },
    },
  };
  extension.activate(context);
  t.after(() => extension.deactivate());
  const desktopProfile = path.join(desktop.path, "profile");
  await mkdir(desktopProfile, { recursive: true });
  await fs.writeFile(path.join(desktopProfile, "settings.json"), '{"defaultModel":"desktop"}');
  await commands.get("piAgent.setUp")();
  await commands.get("piAgent.setUp")();
  assert.deepEqual(launched, [31415]);
  const managed = connect.mock.calls[0].arguments[0];
  assert.equal(managed.profile, undefined);
  assert(managed.credentials);
  assert.equal(await fs.readFile(path.join(storage, "profile", "settings.json"), "utf8"), '{"defaultModel":"desktop"}');
  await assert.rejects(fs.stat(path.join(storage, "profile", "models.json")), { code: "ENOENT" });
  const [other, chatHost] = settings.get(HOSTS_KEY);
  assert.deepEqual(other, unrelated);
  assert(chatHost.connectionToken);
  assert.equal(chatHost.name, path.basename(storage));

  await commands.get("piAgent.signIn")();
  assert.deepEqual(terminals, []);
  const picker = t.mock.method(vscode.window, "showQuickPick", async (items, options) =>
    items.find((item) => (options.title === "Sign in to Pi" ? item.provider?.id === "fixture-both" : item.apiKey)),
  );
  await commands.get("piAgent.signIn")();
  picker.mock.restore();
  assert.equal(terminals.length, 1);
  assert.equal(terminals[0].cwd, uri);
  assert.deepEqual(terminals[0].shellArgs.slice(1), ["auth", "login", "fixture-both", "--api-key"]);
  const loginProfile = terminals[0].env.PI_CODING_AGENT_DIR;
  assert(loginProfile.startsWith(path.join(storage, "login-")));
  assert.equal(await fs.readFile(path.join(loginProfile, "settings.json"), "utf8"), '{"defaultModel":"desktop"}');
  const credential = { type: "api_key", key: "signed-in" };
  await fs.writeFile(path.join(loginProfile, "auth.json"), JSON.stringify({ "fixture-both": credential }));
  for (const listener of closeTerminal) listener(terminals[0].terminal);
  await commands.get("piAgent.showDiagnostics")();
  assert.deepEqual(JSON.parse(secrets.get("pi.credentials")).auth, { "fixture-both": credential });
  await assert.rejects(fs.stat(loginProfile), { code: "ENOENT" });
  assert.deepEqual(JSON.parse(await managed.credentials.read(AbortSignal.timeout(1000))), {
    "fixture-both": credential,
  });

  const accountPicker = t.mock.method(vscode.window, "showQuickPick", async (items, options) => {
    assert.equal(options.title, "Sign in to Pi");
    assert.equal(items[0].label, "Open Pi and run /login myself");
    assert.deepEqual(items[1], { label: "Providers", kind: vscode.QuickPickItemKind.Separator });
    return items.find((item) => item.provider?.id === "fixture-oauth");
  });
  await commands.get("piAgent.signIn")();
  accountPicker.mock.restore();
  assert.deepEqual(terminals[1].shellArgs.slice(1), ["auth", "login", "fixture-oauth"]);

  discover.mock.mockImplementationOnce(async () => {
    throw new Error("Discovery failed");
  });
  const fallback = t.mock.method(vscode.window, "showQuickPick", async (items) => {
    assert.equal(items.length, 1);
    return items[0];
  });
  await commands.get("piAgent.signIn")();
  fallback.mock.restore();
  assert.deepEqual(terminals[2].shellArgs.slice(1), ["--no-session"]);
  assert.deepEqual(launched, [31415]);

  cancelInstall = true;
  await commands.get("piAgent.reinstallRuntime")();
  cancelInstall = false;
  assert.equal(install.mock.callCount(), 0);
  assert.equal(stopped, 0);
  assert.deepEqual(settings.get(HOSTS_KEY), [unrelated, chatHost]);

  // Cancel folder selection after entering a new port.
  vscode.workspace.workspaceFolders.push({ name: "Other", uri: { ...uri, toString: () => "file:///other" } });
  await commands.get("piAgent.configurePorts")();
  assert.equal(stores.get("pi.connection").listenerPort, undefined);
  assert.equal(stopped, 0);

  await commands.get("piAgent.setUpAgents")();
  assert.equal(openedAgents, 1);
  assert.deepEqual(launched, [31415]);
  const url = new URL(clipboard);
  assert.equal(url.host, chatHost.address);
  assert.equal(url.searchParams.get("tkn"), chatHost.connectionToken);
  assert.deepEqual(settings.get(SYNC_KEY), [HOSTS_KEY, AGENTS_HOSTS_KEY]);
  assert.equal(settings.has(AGENTS_HOSTS_KEY), false);

  // Leave an Agents confirmation open while the extension host shuts down.
  const modal = Promise.withResolvers();
  const started = Promise.withResolvers();
  t.mock.method(vscode.window, "showInformationMessage", async () => {
    started.resolve();
    return modal.promise;
  });
  const handoff = commands.get("piAgent.setUpAgents")();
  await started.promise;
  await extension.deactivate();
  assert.equal(stopped, 1);
  assert.deepEqual(settings.get(HOSTS_KEY), [unrelated]);
  clipboard = "user clipboard contents";
  modal.resolve("Copy URL and Open Agents");
  await handoff;
  assert.equal(openedAgents, 1);
  assert.equal(clipboard, "user clipboard contents");
  assert.deepEqual(errors, []);

  // A saved listener port survives an update. A missing forward must not prompt during restore.
  stores.set("pi.connection", { ...stores.get("pi.connection"), listenerPort: 31546 });
  vscode.env.remoteName = "wsl";
  vscode.env.asExternalUri = async () => vscode.Uri.parse("http://0.0.0.0:31546/");
  extension.activate(context);
  await commands.get("piAgent.showDiagnostics")();
  assert.deepEqual(launched, [31415, 31546]);
  assert.equal(portPrompts, 1);
  assert.equal(stopped, 2);
  assert.match(errors.at(-1), /couldn't restore a private forward/);
  assert.deepEqual(settings.get(HOSTS_KEY), [unrelated]);

  await t.test("a multi-root Dev Container registers the chosen root in the Chat picker", async () => {
    await extension.deactivate();
    const previousErrors = errors.length;
    stores.delete("pi.connection");
    vscode.env.remoteName = "dev-container";
    vscode.env.asExternalUri = async () => vscode.Uri.parse("http://localhost:32416/");
    const root = (name) => ({
      name,
      uri: {
        scheme: "vscode-remote",
        authority: "dev-container+fixture",
        fsPath: path.join(storage, name),
        toString: () => `vscode-remote://dev-container+fixture/workspaces/${name}`,
      },
    });
    const first = root("container-first");
    const chosen = root("container-chosen");
    await Promise.all([first, chosen].map(({ uri }) => mkdir(uri.fsPath)));
    vscode.workspace.workspaceFolders = [first, chosen];
    const picker = t.mock.method(vscode.window, "showQuickPick", async (items) =>
      items.find((item) => item.folder === chosen),
    );
    const notices = [];
    const notifications = t.mock.method(
      vscode.window,
      "showInformationMessage",
      async (message, options, firstAction) => {
        notices.push(message);
        if (options?.modal) return firstAction;
      },
    );
    extension.activate(context);
    await commands.get("piAgent.setUp")();
    assert.deepEqual(errors.slice(previousErrors), []);
    assert.equal(directories.at(-1), chosen.uri.fsPath);
    // The host needs the window's remote to read the `vscode-remote:` files VS Code attaches.
    assert.equal(connect.mock.calls.at(-1).arguments[0].authority, "dev-container+fixture");
    assert.equal(stores.get("pi.connection").folder, chosen.uri.toString());
    assert.equal(settings.get(HOSTS_KEY).at(-1).name, chosen.name);
    assert(notices.at(-1).includes(chosen.uri.fsPath));
    picker.mock.restore();
    notifications.mock.restore();
  });

  await t.test("Remote SSH starts Pi in the remote folder and shares its private forward", async () => {
    await extension.deactivate();
    const previousErrors = errors.length;
    stores.delete("pi.connection");
    vscode.env.remoteName = "ssh-remote";
    const remoteProject = path.join(storage, "ssh-project");
    await mkdir(remoteProject);
    const remoteUri = `vscode-remote://ssh-remote+fixture${remoteProject}`;
    vscode.workspace.workspaceFolders = [
      {
        name: "SSH project",
        uri: {
          scheme: "vscode-remote",
          authority: "ssh-remote+fixture",
          fsPath: remoteProject,
          toString: () => remoteUri,
        },
      },
    ];
    const forwarded = [];
    vscode.env.asExternalUri = async (uri) => {
      forwarded.push(uri.toString());
      return vscode.Uri.parse("http://localhost:32415/");
    };
    extension.activate(context);
    await commands.get("piAgent.setUp")();
    assert.deepEqual(errors.slice(previousErrors), []);
    assert.equal(directories.at(-1), remoteProject);
    assert.equal(connect.mock.calls.at(-1).arguments[0].authority, "ssh-remote+fixture");
    assert.equal(launched.at(-1), 31415);
    assert.deepEqual(forwarded, ["http://0.0.0.0:31415/"]);
    assert.equal(stores.get("pi.connection").folder, remoteUri);
    const [other, sshChatHost] = settings.get(HOSTS_KEY);
    assert.deepEqual(other, unrelated);
    assert.equal(sshChatHost.address, "localhost:32415");

    const launches = launched.length;
    await commands.get("piAgent.setUpAgents")();
    assert.equal(openedAgents, 2);
    const sshUrl = new URL(clipboard);
    assert.equal(sshUrl.host, sshChatHost.address);
    assert.equal(sshUrl.searchParams.get("tkn"), sshChatHost.connectionToken);
    assert.equal(launched.length, launches);
    assert.equal(settings.has(AGENTS_HOSTS_KEY), false);
  });

  await t.test("pin the current automatic listener port without restarting Pi", async () => {
    await extension.deactivate();
    stores.delete("pi.connection");
    vscode.env.remoteName = undefined;
    vscode.workspace.workspaceFolders = [fakeFolder];
    extension.activate(context);
    await commands.get("piAgent.setUp")();
    assert.equal(connect.mock.calls.at(-1).arguments[0].port, undefined);
    assert.equal(connect.mock.calls.at(-1).arguments[0].authority, undefined, "a local window has no remote");
    const launches = launched.length;
    const stops = stopped;
    const prompt = t.mock.method(vscode.window, "showInputBox", async (options) => {
      assert.equal(options.value, "31415");
      return options.value;
    });
    try {
      await commands.get("piAgent.configurePorts")();
    } finally {
      prompt.mock.restore();
    }
    assert.equal(launched.length, launches);
    assert.equal(stopped, stops);
    assert.equal(stores.get("pi.connection").listenerPort, 31415);

    await extension.deactivate();
    extension.activate(context);
    await commands.get("piAgent.showDiagnostics")();
    assert.equal(launched.length, launches + 1);
    assert.equal(connect.mock.calls.at(-1).arguments[0].port, 31415);
  });

  await t.test("changing the Pi profile offers a restart instead of restarting Pi", async () => {
    const launches = launched.length;
    const stops = stopped;
    const offers = [];
    let choice;
    const notifications = t.mock.method(vscode.window, "showInformationMessage", async (message, ...actions) => {
      offers.push({ message, actions });
      return choice;
    });
    const restart = t.mock.method(vscode.commands, "executeCommand", async (id) => {
      if (id === "setContext") return;
      assert.equal(id, "piAgent.restartHost");
    });
    const change = async (affected) => {
      for (const listener of configurationListeners) listener({ affectsConfiguration: (key) => key === affected });
      await new Promise((resolve) => setImmediate(resolve));
    };
    try {
      await change("piAgent.profileDirectory"); // The setting hasn't moved off the running profile.
      assert.deepEqual(offers, []);
      settings.set("piAgent.profileDirectory", path.join(storage, "another-profile"));
      await change("editor.fontSize");
      assert.deepEqual(offers, []);
      await change("piAgent.profileDirectory");
      assert.equal(offers.length, 1);
      assert.deepEqual(offers[0].actions, ["Restart Host"]);
      assert.equal(restart.mock.callCount(), 0);
      choice = "Restart Host";
      await change("piAgent.profileDirectory");
      assert.equal(restart.mock.callCount(), 1);
      assert.equal(launched.length, launches);
      assert.equal(stopped, stops);
    } finally {
      settings.delete("piAgent.profileDirectory");
      notifications.mock.restore();
      restart.mock.restore();
    }
  });

  await t.test("each workspace that selects the same folder gets its own host and history", async () => {
    await extension.deactivate();
    stores.clear();
    vscode.env.remoteName = undefined;
    vscode.workspace.workspaceFolders = [fakeFolder];
    const previousErrors = errors.length;
    const setup = async (workspace) => {
      context.storageUri = workspace && { scheme: "file", fsPath: path.join(storage, "workspaceStorage", workspace) };
      extension.activate(context);
      await commands.get("piAgent.setUp")();
      await extension.deactivate();
      return projects.at(-1);
    };
    const folder = await setup("folder");
    const codeWorkspace = await setup("code-workspace");
    const reopened = await setup("folder");
    assert.deepEqual(errors.slice(previousErrors), []);
    assert.equal(folder.cwd, codeWorkspace.cwd);
    assert.notEqual(folder.id, codeWorkspace.id);
    assert.notEqual(folder.history, codeWorkspace.history);
    assert.equal(reopened.id, folder.id);
    assert.equal(reopened.history, folder.history);
    assert(folder.history.startsWith(path.join(storage, "workspaceStorage", "folder") + path.sep));

    const launches = launched.length;
    await setup(undefined);
    assert.equal(launched.length, launches);
    assert.match(errors.at(-1), /Open a folder or workspace/);
  });

  await t.test("a configured Pi profile replaces the managed profile and its credentials", async () => {
    await extension.deactivate();
    stores.clear();
    context.storageUri = { scheme: "file", fsPath: path.join(storage, "workspaceStorage", "folder") };
    const profile = path.join(storage, "my-pi-profile");
    settings.set("piAgent.profileDirectory", profile);
    try {
      extension.activate(context);
      await commands.get("piAgent.setUp")();
      const options = connect.mock.calls.at(-1).arguments[0];
      assert.equal(options.profile, profile);
      assert.equal(options.credentials, undefined);
      await commands.get("piAgent.signOut")();
      assert.match(errors.at(-1), /piAgent.profileDirectory/);
    } finally {
      settings.delete("piAgent.profileDirectory");
    }
  });

  await t.test("the status bar, palette, and error buttons follow Pi's state", async () => {
    await extension.deactivate();
    stores.clear();
    vscode.env.remoteName = undefined;
    vscode.workspace.workspaceFolders = [fakeFolder];
    context.storageUri = { scheme: "file", fsPath: path.join(storage, "workspaceStorage", "status") };
    const prompts = [];
    const prompt = t.mock.method(vscode.window, "showInformationMessage", async (message, ...actions) => {
      prompts.push(actions);
      return actions.includes("Don't Ask Again") ? "Don't Ask Again" : undefined;
    });
    try {
      extension.activate(context);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(prompts, [["Set Up Chat", "Don't Ask Again"]]);
      assert.equal(status.visible, false);
      assert.equal(contexts.get("piAgent.connected"), false);
      await extension.deactivate();
      extension.activate(context);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(prompts.length, 1, "Don't Ask Again is remembered");

      await commands.get("piAgent.deleteSession")();
      assert.match(errors.at(-1), /Run Pi: Set Up Chat first/);
      assert.deepEqual(errorButtons.at(-1), ["Set Up Chat", "Show Diagnostics"]);

      await commands.get("piAgent.setUp")();
      assert.equal(status.visible, true);
      assert.equal(status.text, "$(pi-logo)");
      assert.equal(contexts.get("piAgent.connected"), true);
      assert.equal(contexts.get("piAgent.enabled"), true);

      await commands.get("piAgent.disconnect")();
      assert.equal(status.visible, false);
      assert.equal(contexts.get("piAgent.connected"), false);
      assert.equal(contexts.get("piAgent.enabled"), false);
    } finally {
      prompt.mock.restore();
    }
  });

  await t.test("piAgent.autoStart off leaves Pi stopped until the person starts it", async () => {
    await extension.deactivate();
    stores.clear();
    vscode.env.remoteName = undefined;
    vscode.workspace.workspaceFolders = [fakeFolder];
    context.storageUri = { scheme: "file", fsPath: path.join(storage, "workspaceStorage", "autostart") };
    const prompt = t.mock.method(vscode.window, "showInformationMessage", async () => undefined);
    try {
      extension.activate(context);
      await commands.get("piAgent.setUp")();
      assert.equal(status.text, "$(pi-logo)");
      await extension.deactivate();
      assert.equal(stores.get("pi.connection").active, true);

      const launches = launched.length;
      settings.set("piAgent.autoStart", false);
      extension.activate(context);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(launched.length, launches, "Pi didn't start by itself");
      assert.equal(status.visible, true);
      assert.equal(status.text, "$(pi-logo) $(debug-start)");
      assert.equal(contexts.get("piAgent.connected"), false);
      await extension.deactivate();

      settings.delete("piAgent.autoStart");
      extension.activate(context);
      for (let wait = 0; wait < 100 && status.text !== "$(pi-logo)"; wait++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      assert(launched.length > launches, "Pi starts by itself by default");
      await commands.get("piAgent.disconnect")();
    } finally {
      settings.delete("piAgent.autoStart");
      prompt.mock.restore();
    }
  });

  await t.test("Configure Ports offers port forwarding only on a remote", async () => {
    const offered = [];
    const picker = t.mock.method(vscode.window, "showQuickPick", async (items, options) => {
      offered.push(items.map((item) => item.label));
      assert.equal(options.title, "Configure Ports");
    });
    try {
      vscode.env.remoteName = undefined;
      await commands.get("piAgent.configurePorts")();
      vscode.env.remoteName = "ssh-remote";
      await commands.get("piAgent.configurePorts")();
    } finally {
      vscode.env.remoteName = undefined;
      picker.mock.restore();
    }
    assert.deepEqual(offered, [["Listener Port"], ["Listener Port", "Port Forwarding"]]);
  });
});
