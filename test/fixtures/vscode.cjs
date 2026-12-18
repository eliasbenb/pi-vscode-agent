// A small, stateful stand-in for the parts of the `vscode` API the extension uses.
const fs = require("node:fs/promises");
const Module = require("node:module");
const path = require("node:path");

class FileSystemError extends Error {
  constructor(error) {
    super(error.message);
    this.code = error.code === "ENOENT" ? "FileNotFound" : error.code;
  }
}

class Uri {
  constructor({ scheme = "file", authority = "", path: uriPath = "", query = "", fragment = "" }) {
    Object.assign(this, { scheme, authority, path: uriPath, query, fragment });
  }
  get fsPath() {
    return this.path;
  }
  toString() {
    const query = this.query ? `?${this.query}` : "";
    const fragment = this.fragment ? `#${this.fragment}` : "";
    return `${this.scheme}://${this.authority}${this.path}${query}${fragment}`;
  }
  static file(fsPath) {
    return new Uri({ path: fsPath });
  }
  static parse(value) {
    const url = new URL(value);
    return new Uri({
      scheme: url.protocol.slice(0, -1),
      authority: decodeURIComponent(url.host),
      path: decodeURIComponent(url.pathname),
      query: url.search.slice(1),
      fragment: url.hash.slice(1),
    });
  }
  static joinPath(uri, ...parts) {
    return new Uri({ ...uri, path: path.posix.join(uri.path, ...parts) });
  }
}

class TabInputText {
  constructor(uri) {
    this.uri = uri;
  }
}
class TabInputTextDiff {
  constructor(original, modified) {
    Object.assign(this, { original, modified });
  }
}
class Range {
  constructor(start, end) {
    Object.assign(this, { start, end });
  }
}
class WorkspaceEdit {
  replacements = [];
  replace(uri, range, text) {
    this.replacements.push({ uri, range, text });
  }
}
class RelativePattern {
  constructor(baseUri, pattern) {
    Object.assign(this, { baseUri, pattern });
  }
}

/** Listeners for one event, which a test fires with `emit`. */
function emitter() {
  const listeners = new Set();
  const event = (listener) => {
    listeners.add(listener);
    return { dispose: () => listeners.delete(listener) };
  };
  event.emit = (value) => {
    for (const listener of listeners) listener(value);
  };
  return event;
}

/** A text document backed by a real file, as VS Code opens User Settings or argv.json. */
function textDocument(uri) {
  let text;
  let saved;
  return {
    uri,
    isDirty: false,
    version: 1,
    async load() {
      text = saved = await fs.readFile(uri.path, "utf8");
      return this;
    },
    getText: () => text,
    setText(next) {
      text = next;
      this.isDirty = text !== saved;
      this.version++;
    },
    positionAt: (offset) => ({ offset }),
    async save() {
      await fs.writeFile(uri.path, text);
      saved = text;
      this.isDirty = false;
      return true;
    },
  };
}

const FileType = { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 };
const typeOf = (info) =>
  info.isSymbolicLink()
    ? FileType.SymbolicLink
    : info.isDirectory()
      ? FileType.Directory
      : info.isFile()
        ? FileType.File
        : FileType.Unknown;

const unwrap =
  (operation) =>
  async (...args) => {
    try {
      return await operation(...args);
    } catch (error) {
      throw new FileSystemError(error);
    }
  };

/**
 * `desktop` is a directory standing in for VS Code's data on the person's computer: User Settings and
 * argv.json. Commands that open those files make them the active editor.
 */
function fakeVscode(desktop) {
  const disposable = { dispose() {} };
  const state = {};
  const status = {};
  const tabs = [];
  const files = {
    "workbench.action.openApplicationSettingsJson": new Uri({
      scheme: "vscode-userdata",
      path: path.join(desktop, "User", "settings.json"),
    }),
    // Not a file: URI. Pi finds argv.json by its path alone.
    "workbench.action.configureRuntimeArguments": new Uri({
      scheme: "vscode-local",
      path: path.join(desktop, ".vscode", "argv.json"),
    }),
  };
  const documents = new Map();
  const message =
    (kind) =>
    async (text, ...rest) => {
      const options = typeof rest[0] === "object" && rest[0] !== null ? rest.shift() : undefined;
      state.messages.push({ kind, text, options, actions: rest });
      if (kind === "error") state.errors.push(text);
      return state.answer(kind, text, options, rest);
    };
  const vscode = {
    version: "1.150.0",
    FileSystemError,
    FileType,
    Uri,
    Range,
    RelativePattern,
    WorkspaceEdit,
    TabInputText,
    TabInputTextDiff,
    StatusBarAlignment: { Right: 2 },
    ThemeColor: class {
      constructor(id) {
        this.id = id;
      }
    },
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    ViewColumn: { Active: -1 },
    CancellationTokenSource: class {
      token = {};
      cancel() {}
      dispose() {}
    },
    QuickPickItemKind: { Separator: -1 },
    UIKind: { Desktop: 1, Web: 2 },
    ProgressLocation: { Notification: 15 },
    chat: {},
    env: {
      uiKind: 1,
      remoteName: undefined,
      asExternalUri: async (uri) => uri,
      clipboard: {
        writeText: async (text) => void (state.clipboard = text),
        readText: async () => state.clipboard,
      },
    },
    workspace: {
      async openTunnel() {
        throw new Error("Tunnel API is unavailable");
      },
      isTrusted: true,
      workspaceFolders: [],
      workspaceFile: undefined,
      fs: {
        readFile: unwrap((uri) => fs.readFile(uri.path)),
        writeFile: unwrap((uri, data) => fs.writeFile(uri.path, data)),
        createDirectory: unwrap((uri) => fs.mkdir(uri.path, { recursive: true })),
        rename: unwrap((from, to) => fs.rename(from.path, to.path)),
        readDirectory: unwrap(async (uri) =>
          (await fs.readdir(uri.path, { withFileTypes: true })).map((entry) => [entry.name, typeOf(entry)]),
        ),
        stat: unwrap(async (uri) => {
          const info = await fs.lstat(uri.path);
          return { mtime: info.mtimeMs, type: typeOf(info) };
        }),
        delete: unwrap(async (uri, options) => {
          if (options?.recursive) return fs.rm(uri.path, { recursive: true });
          if ((await fs.stat(uri.path)).isDirectory()) return fs.rmdir(uri.path);
          await fs.unlink(uri.path);
        }),
      },
      onDidChangeWorkspaceFolders: (listener) => state.workspaceFolders(listener),
      onDidSaveTextDocument: () => disposable,
      createFileSystemWatcher(pattern) {
        const watcher = {
          pattern,
          disposed: false,
          onDidCreate: emitter(),
          onDidChange: emitter(),
          onDidDelete: emitter(),
          dispose: () => void (watcher.disposed = true),
        };
        state.watchers.push(watcher);
        return watcher;
      },
      onDidChangeConfiguration: (listener) => {
        state.configurationListeners.push(listener);
        return disposable;
      },
      getConfiguration: () => ({
        get: (key) => state.workspaceSettings.get(key) ?? state.settings.get(key),
        inspect: (key) => ({ globalValue: state.settings.get(key), workspaceValue: state.workspaceSettings.get(key) }),
        update: async (key, value, target) => {
          const settings = target === vscode.ConfigurationTarget.Global ? state.settings : state.workspaceSettings;
          if (value === undefined) settings.delete(key);
          else settings.set(key, value);
          for (const listener of state.configurationListeners)
            listener({ affectsConfiguration: (name) => name === key });
        },
      }),
      async applyEdit(edit) {
        for (const { uri, range, text } of edit.replacements) {
          const document = documents.get(uri.toString());
          if (!document) return false;
          const before = document.getText();
          document.setText(before.slice(0, range.start.offset) + text + before.slice(range.end.offset));
        }
        return true;
      },
    },
    window: {
      activeTextEditor: undefined,
      tabGroups: {
        get all() {
          return [{ tabs }];
        },
        async close(closing) {
          for (const tab of [closing].flat()) tabs.splice(tabs.indexOf(tab) >>> 0, 1);
          return true;
        },
      },
      createOutputChannel: () => ({ ...disposable, appendLine() {}, show() {} }),
      createStatusBarItem: () => status,
      createWebviewPanel(_id, title, _column, options) {
        let receive;
        let onDispose;
        const panel = {
          title,
          options,
          visible: true,
          reveals: 0,
          messages: [],
          reveal: () => ++panel.reveals,
          dispose() {
            if (!panel.visible) return;
            panel.visible = false;
            onDispose?.();
          },
          onDidDispose: (listener) => void (onDispose = listener),
          onDidChangeViewState: () => disposable,
          receive: (message) => receive(message),
          webview: {
            asWebviewUri: (uri) => uri,
            cspSource: "https://fixture.invalid",
            async postMessage(message) {
              panel.messages.push(message);
              return true;
            },
            onDidReceiveMessage: (listener) => void (receive = listener),
          },
        };
        state.panels.push(panel);
        return panel;
      },
      showInformationMessage: message("info"),
      showWarningMessage: message("warning"),
      showErrorMessage: message("error"),
      showQuickPick: (items, options) => state.pick(items, options),
      showInputBox: (options) => state.input(options),
      showOpenDialog: async () => undefined,
      showTextDocument: async () => undefined,
      async withProgress(options, task) {
        state.progress.push(options);
        return task({ report() {} }, { isCancellationRequested: false, onCancellationRequested: () => disposable });
      },
      createTerminal(options) {
        const terminal = { show() {} };
        state.terminals.push({ ...options, terminal });
        return terminal;
      },
      onDidCloseTerminal(listener) {
        state.closeTerminal.push(listener);
        return disposable;
      },
      onDidChangeWindowState: (listener) => state.windowState(listener),
    },
    commands: {
      registerCommand(id, run) {
        state.commands.set(id, run);
        return disposable;
      },
      async executeCommand(id, ...args) {
        if (id === "setContext") return void state.contexts.set(...args);
        state.executed.push(id);
        if (state.commands.has(id)) return state.commands.get(id)(...args);
        const uri = files[id];
        if (!uri) return;
        const key = uri.toString();
        const document = documents.get(key) ?? (await textDocument(uri).load());
        documents.set(key, document);
        if (!tabs.some((tab) => tab.input.uri.toString() === key)) tabs.push({ input: new TabInputText(uri) });
        vscode.window.activeTextEditor = { document };
      },
    },
  };
  // As VS Code does, check that the extension may use the proposal, then the host, before adding it.
  function registerRemoteAgentHost(host) {
    if (!state.proposalAllowed)
      throw new Error(
        "Extension 'eliasbenb.pi-vscode-agent' CANNOT use API proposal: remoteAgentHost.\nIts package.json#enabledApiProposals-property declares:  but NOT remoteAgentHost.",
      );
    if (typeof host?.name !== "string" || !host.name.trim()) throw new Error("A remote agent host needs a name.");
    const entry = { ...host };
    state.registered.push(entry);
    return { dispose: () => state.registered.splice(state.registered.indexOf(entry) >>> 0, 1) };
  }

  /** Back to a trusted, local, empty window whose VS Code has the remote agent host API. */
  function reset() {
    Object.assign(state, {
      settings: new Map(),
      workspaceSettings: new Map(),
      panels: [],
      commands: new Map(),
      executed: [],
      contexts: new Map(),
      messages: [],
      errors: [],
      registered: [],
      terminals: [],
      modelCount: 1,
      closeTerminal: [],
      watchers: [],
      windowState: emitter(),
      workspaceFolders: emitter(),
      configurationListeners: [],
      progress: [],
      clipboard: "",
      /** VS Code lets the extension use the remoteAgentHost API: argv.json lists it, or the API is final. */
      proposalAllowed: true,
      /** Answers a dialog or notification. By default, modal dialogs take their first action. */
      answer: (_kind, _message, options, actions) => (options?.modal ? actions[0] : undefined),
      pick: async () => undefined,
      input: async () => undefined,
    });
    Object.assign(status, {
      visible: false,
      text: undefined,
      tooltip: undefined,
      command: undefined,
      backgroundColor: undefined,
      show: () => (status.visible = true),
      hide: () => (status.visible = false),
      dispose() {},
    });
    tabs.length = 0;
    documents.clear();
    vscode.window.activeTextEditor = undefined;
    vscode.chat.registerRemoteAgentHost = registerRemoteAgentHost;
    Object.assign(vscode.workspace, { isTrusted: true, workspaceFolders: [], workspaceFile: undefined });
    Object.assign(vscode.env, { remoteName: undefined, asExternalUri: async (uri) => uri });
  }
  reset();

  return {
    vscode,
    state,
    status,
    tabs,
    files,
    reset,
    run: (command) => state.commands.get(`piAgent.${command}`)(),
  };
}

/** Requires `id` with `vscode` standing in for VS Code's API. */
function requireWithVscode(vscode, id) {
  const load = Module._load;
  Module._load = function (request, ...args) {
    return request === "vscode" ? vscode : Reflect.apply(load, this, [request, ...args]);
  };
  try {
    return require(id);
  } finally {
    Module._load = load;
  }
}

module.exports = { fakeVscode, requireWithVscode, Uri };
