import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import * as vscode from "vscode";
import { COMMANDS, commandId, mentionedCommands, type Command } from "#/commands";
import { isRecord, LOOPBACK, PiError } from "#/common";
import { AGENTS_HOSTS_KEY } from "#/connection/agents-window";
import { FORWARDING_SETTING, type EditorEndpoint } from "#/connection/forwarding";
import { type Host } from "#/connection/registration";
import { fingerprint, RegistrationConflict } from "#/connection/registration-plan";
import { FailureStreak } from "#/host/lease-policy";
import { HostLifecycle } from "#/host/lifecycle";
import { assertRuntimeIdle, Project, type HostLease } from "#/host/project";
import { findNode, PROFILE_FILES, Runtime, selectAgentDirectory, writeManagedProfile } from "#/host/runtime";
import { AHP_VERSION, PI_VERSION } from "#/host/versions";
import { confirmSessionDeletion, setupAgentsWindow } from "#/vscode/connection-ui";
import { child, ifPresent } from "#/vscode/desktop-lock";
import { chooseLogin } from "#/vscode/login";
import { ManagedProfile } from "#/vscode/managed-profile";
import { askForwardedPort, askPort, checkForwarding, editorEndpoint, type ForwardingPreference } from "#/vscode/ports";
import { checkChat, DesktopSettings } from "#/vscode/settings";
import { checkTrust, hasFolder, readPreferences, selectFolder, type Preferences } from "#/vscode/workspace";

const GUIDE = "https://github.com/eliasbenb/pi-vscode-agent#get-started";
const PREFERENCES = "pi.connection";
const NO_PROMPT = "pi.noSetupPrompt";
const PROFILE_SETTING = "piAgent.profileDirectory";
const AUTO_START_SETTING = "piAgent.autoStart";
const RUNTIME_LABEL = `pi-ahp ${AHP_VERSION} / Pi ${PI_VERSION}`;
type ConnectMode = "setup" | "restore" | "restart" | "update";

interface Connection {
  folder: vscode.WorkspaceFolder;
  scope: HostLifecycle;
  host: HostLease;
  /** The Pi profile this host was started with, or undefined for the managed profile. */
  profile: string | undefined;
  settings: DesktopSettings;
  project: Project;
  endpoint: EditorEndpoint;
  registration: Host;
}

/** How many log lines the diagnostics report keeps. */
const RECENT_LINES = 200;
/** Connection tokens and secrets are 43 base64url characters; keep them out of the log. */
const redact = (text: string) => text.replace(/[A-Za-z0-9_-]{43}/g, "<redacted>");

/** Whether Pi starts by itself when a workspace that used it opens. On unless turned off. */
function autoStart() {
  return vscode.workspace.getConfiguration().get<boolean>(AUTO_START_SETTING) !== false;
}

function agentDirectory() {
  return selectAgentDirectory(vscode.workspace.getConfiguration().get<string>(PROFILE_SETTING));
}

class PiExtension {
  private readonly runtime: Runtime;
  private readonly output = vscode.window.createOutputChannel("Pi");
  private readonly recent: string[] = [];
  private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  private readonly contexts = new Map<string, boolean>();
  private readonly profileFiles = new Set<string>();
  private connecting = false;
  private readonly lifetime = new AbortController();
  private queue = Promise.resolve();
  private scope?: HostLifecycle;
  private connection?: Connection;
  private saved: Preferences;
  private readonly logins = new Set<string>();

  constructor(private readonly context: vscode.ExtensionContext) {
    this.runtime = new Runtime(context.globalStorageUri.fsPath);
    this.saved = readPreferences(context.workspaceState.get(PREFERENCES));
  }

  /** Each folder or `.code-workspace` window has its own storage, on the same machine as Pi. */
  private openProject(folder: vscode.WorkspaceFolder) {
    const storage = this.context.storageUri;
    if (storage?.scheme !== "file") throw new PiError("Open a folder or workspace before setting up Pi.");
    return Project.open(this.runtime, folder.uri.fsPath, storage.fsPath);
  }

  private get environmentLabel() {
    return `${vscode.env.remoteName ?? "local"} (${process.platform}/${process.arch})`;
  }

  private async save(change: Preferences) {
    const next = { ...this.saved, ...change };
    await this.context.workspaceState.update(PREFERENCES, next);
    this.saved = next;
    this.render();
  }

  private setContext(key: string, value: boolean) {
    if (this.contexts.get(key) === value) return;
    this.contexts.set(key, value);
    void vscode.commands.executeCommand("setContext", key, value);
  }

  /** The status bar shows whether this window's Pi is running, and offers the next step. */
  private render() {
    const connection = this.connection;
    this.setContext("piAgent.connected", Boolean(connection));
    this.setContext("piAgent.enabled", Boolean(connection || this.saved.active));
    const status = this.status;
    status.backgroundColor = undefined;
    if (connection) {
      const models = connection.host.health.modelCount;
      status.text = models ? "$(pi-logo)" : "$(pi-logo) $(warning)";
      const details = [
        `Project: ${connection.project.cwd}`,
        `Models: ${models}`,
        `Profile: ${connection.profile ?? "managed by the extension"}`,
        `Environment: ${this.environmentLabel}`,
        `Runtime: ${RUNTIME_LABEL}`,
      ].join("\n");
      status.tooltip = models
        ? `Pi is running. Click for Pi commands.\n\n${details}`
        : `Pi has no models. Click to sign in.\n\n${details}`;
      if (!models) status.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
      status.command = models
        ? { title: "Pi commands", command: "workbench.action.quickOpen", arguments: [">Pi: "] }
        : commandId("signIn");
    } else if (this.connecting) {
      status.text = "$(pi-logo) $(sync~spin)";
      status.tooltip = "Pi is starting.";
      status.command = commandId("showDiagnostics");
    } else if (this.saved.active && !autoStart()) {
      status.text = "$(pi-logo) $(debug-start)";
      status.tooltip = `Pi doesn't start by itself because ${AUTO_START_SETTING} is off. Click to start it.`;
      status.command = commandId("restartHost");
    } else if (this.saved.active) {
      status.text = "$(pi-logo) $(debug-disconnect)";
      status.tooltip = "Pi isn't running in this window. Click to restart the host.";
      status.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
      status.command = commandId("restartHost");
    } else return status.hide();
    status.show();
  }

  activate() {
    const command = (id: Command, run: () => Promise<void>) =>
      vscode.commands.registerCommand(commandId(id), () => this.enqueue(run));
    this.context.subscriptions.push(
      this.output,
      this.status,
      command("setUp", () => this.connect("setup")),
      command("setUpAgents", () => this.agentsWindow()),
      command("signIn", () => this.signIn()),
      command("signOut", () => this.signOut()),
      command("editProfile", () => this.editProfile()),
      command("importProfile", () => this.importProfile()),
      command("restartHost", () => this.connect("restart")),
      command("reinstallRuntime", () => this.connect("update")),
      command("configurePorts", () => this.configurePorts()),
      command("deleteSession", () => confirmSessionDeletion(this.connectionUI())),
      command("showDiagnostics", () => this.diagnostics()),
      command("disconnect", () => this.disconnectWorkspace()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.onWorkspaceChange()),
      vscode.workspace.onDidSaveTextDocument((document) => {
        if (this.profileFiles.has(document.uri.toString()))
          this.offerRestart("Pi reads its profile when the host starts.");
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        const current = this.connection;
        if (current && event.affectsConfiguration(FORWARDING_SETTING)) {
          try {
            checkForwarding();
          } catch (error) {
            this.invalidate(current.scope, error);
          }
        }
        if (current && event.affectsConfiguration(PROFILE_SETTING)) this.onProfileChange(current);
        if (event.affectsConfiguration(AUTO_START_SETTING)) this.render();
      }),
    );
    this.render();
    if (!vscode.workspace.workspaceFolders?.length || !vscode.workspace.isTrusted) return;
    if (this.saved.active) {
      if (autoStart()) void this.enqueue(() => this.connect("restore"));
    } else {
      // A profile that already consented can clean up entries from a crashed project
      // without starting Pi or asking an unrelated project to install it.
      void DesktopSettings.open(this.context.globalState, false)
        .then((settings) => settings.remove())
        .catch(() => {});
      if (!this.context.globalState.get(NO_PROMPT))
        this.notice(vscode.window.showInformationMessage("Use Pi in Chat?", COMMANDS.setUp, "Don't Ask Again"), {
          [COMMANDS.setUp]: () => vscode.commands.executeCommand(commandId("setUp")),
          "Don't Ask Again": () => this.context.globalState.update(NO_PROMPT, true),
        });
    }
  }

  private enqueue(run: () => Promise<void>) {
    this.queue = this.queue
      .then(async () => {
        if (!this.lifetime.signal.aborted) await run();
      })
      .catch((error: unknown) => this.report(error))
      .finally(() => {
        if (!this.lifetime.signal.aborted) this.render();
      });
    return this.queue;
  }

  private notice<T>(notice: Thenable<T>, actions: Record<string, () => unknown> = {}) {
    void Promise.resolve(notice)
      .then(async (choice) => {
        if (typeof choice === "string" && !this.lifetime.signal.aborted) await actions[choice]?.();
      })
      .catch(() => {});
  }

  /** Offer the commands a message names as buttons, so "Run Pi: Restart Host" is one click. */
  private commandNotice(
    notice: (message: string, ...items: string[]) => Thenable<string | undefined>,
    message: string,
    extra: Command[] = [],
  ) {
    const commands = [...new Set([...mentionedCommands(message), ...extra])];
    this.notice(
      notice(message, ...commands.map((command) => COMMANDS[command])),
      Object.fromEntries(
        commands.map((command) => [COMMANDS[command], () => vscode.commands.executeCommand(commandId(command))]),
      ),
    );
  }

  private offerRestart(message: string) {
    this.commandNotice(vscode.window.showInformationMessage, `${message} Run Pi: Restart Host to apply it.`);
  }

  /** Writes to the Pi output channel and keeps recent lines for the diagnostics report. */
  private log(line: string) {
    this.output.appendLine(line);
    this.recent.push(`${new Date().toISOString()} ${line}`);
    if (this.recent.length > RECENT_LINES) this.recent.splice(0, this.recent.length - RECENT_LINES);
  }

  private report(error: unknown) {
    if (this.lifetime.signal.aborted) return;
    const message =
      error instanceof PiError ? error.message : "Something went wrong. Run Pi: Show Diagnostics for details.";
    this.log(`Error: ${message}`);
    if (!(error instanceof PiError))
      this.log(redact(error instanceof Error ? (error.stack ?? error.message) : String(error)));
    this.commandNotice(vscode.window.showErrorMessage, `Pi: ${message}`, ["showDiagnostics"]);
  }

  /**
   * A running host keeps the profile it started with. Restarting for the person could end turns in
   * progress and affects other windows sharing the host, so say so and let them choose.
   */
  private onProfileChange(connection: Connection) {
    let next: string | undefined;
    try {
      next = agentDirectory();
    } catch (error) {
      this.report(error);
      return;
    }
    if (next === connection.profile || this.connection !== connection) return;
    this.offerRestart("Pi keeps using its previous profile until the host restarts.");
  }

  private onWorkspaceChange() {
    const connection = this.connection;
    if (connection && !hasFolder(connection.folder)) {
      this.invalidate(
        connection.scope,
        new PiError("Pi's folder was removed. Run Pi: Restart Host to choose another one."),
      );
    }
  }

  private invalidate(scope: HostLifecycle, error: unknown) {
    if (this.scope !== scope || scope.signal.aborted) return;
    this.report(error);
    void this.disconnect(scope).catch((failure: unknown) => this.report(failure));
  }

  private async disconnect(scope = this.scope, forget = false) {
    if (!scope) return;
    if (this.connection?.scope === scope) this.connection = undefined;
    this.render();
    try {
      await scope.close(forget);
    } finally {
      if (this.scope === scope) this.scope = undefined;
    }
  }

  private async consent() {
    if (this.saved.consent) return true;
    const choice = await vscode.window.showWarningMessage(
      "Add Pi to Chat?",
      {
        modal: true,
        detail:
          "Pi will open User Settings to add this host. VS Code saves the connection token there in plain text and makes the host available in other windows. Pi keeps the list out of Settings Sync.\n\nKeep the port private: VS Code may send GitHub credentials to listed hosts. Chat's approval prompts don't control Pi's tools.",
      },
      "Add to Chat",
    );
    if (!choice) return false;
    this.lifetime.signal.throwIfAborted();
    await this.save({ consent: true });
    return true;
  }

  private async connect(mode: ConnectMode, forwarding: ForwardingPreference = "saved", port = this.saved.listenerPort) {
    checkChat();
    checkForwarding();
    if (mode === "setup" && this.connection) {
      await this.connection.settings.assertCurrent(this.connection.registration);
      this.showReady(this.connection);
      return;
    }
    const signal = this.lifetime.signal;
    const folder = await selectFolder(this.saved.folder, mode !== "restore");
    if (!folder) return;
    const project = await this.openProject(folder);
    if (mode === "restore" && this.saved.project && project.folderId !== this.saved.project)
      throw new PiError("This folder now points somewhere else. Run Pi: Set Up Chat to choose it again.");
    const profile = agentDirectory();
    const remote = Boolean(vscode.env.remoteName);
    const current = this.connection;
    const currentPort =
      current?.project.id === project.id && (port === undefined || port === current.host.port)
        ? current.host.port
        : undefined;
    const manualPreflight =
      forwarding === "manual" && currentPort
        ? await askForwardedPort(currentPort, this.saved.manualEditorPort, signal)
        : undefined;
    if (forwarding === "manual" && currentPort && !manualPreflight) return;
    await mkdir(this.runtime.storage, { recursive: true, mode: 0o700 });
    const node = await findNode(this.runtime.storage, signal);
    const install = !(await this.runtime.installed()) || mode === "update";
    if (
      install &&
      !(await vscode.window.showInformationMessage(
        `${mode === "update" ? "Reinstall" : "Install"} Pi in ${vscode.env.remoteName ?? "this environment"}?`,
        {
          modal: true,
          detail: `${RUNTIME_LABEL}\nInstall in: ${this.runtime.directory}\n\n${mode === "update" ? "Close or disconnect the other Pi windows before reinstalling." : "Other projects in this environment share this install."}`,
        },
        mode === "update" ? "Reinstall" : "Install",
      ))
    )
      return;
    if (!(await this.consent())) return;
    const settings = await DesktopSettings.open(this.context.globalState, mode !== "restore");
    const managed = profile ? undefined : new ManagedProfile(this.context.secrets, settings.shared);
    const checkWorkspace = async (signal: AbortSignal) => {
      signal.throwIfAborted();
      checkChat();
      checkForwarding();
      await this.assertProjectFolder(folder, project);
    };
    await checkWorkspace(signal);
    if (install && !(await this.install(node.node, mode === "update"))) return;
    await this.disconnect();
    const scope = new HostLifecycle();
    this.scope = scope;
    this.connecting = true;
    this.render();
    try {
      const host = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Connecting to Pi…" },
        () =>
          scope.run(async (signal) => {
            await checkWorkspace(signal);
            if (managed) await writeManagedProfile(this.runtime.managedProfile, await managed.files());
            return (scope.lease = await project.connect({
              node: node.node,
              preload: this.context.asAbsolutePath("dist/host-preload.mjs"),
              profile,
              credentials: managed,
              port,
              remote,
              authority: remote ? folder.uri.authority : undefined,
              signal,
              onFailure: (error) => this.invalidate(scope, error),
            }));
          }),
      );
      const endpoint = await editorEndpoint(
        host.port,
        {
          preference: forwarding,
          manual: host.port === currentPort ? manualPreflight : undefined,
          saved: this.saved.manualListenerPort === host.port ? this.saved.manualEditorPort : undefined,
          restore: mode === "restore",
        },
        scope.signal,
      );
      if (!endpoint) return;
      let monitor: ReturnType<typeof setInterval> | undefined;
      scope.unregister = async () => {
        clearInterval(monitor);
        if ((await settings.remove()) && !signal.aborted)
          void vscode.window.showWarningMessage("Pi left an edited or duplicate entry in User Settings.");
      };
      const registration = await scope.run(async (signal) => {
        await checkWorkspace(signal);
        const registration = await this.registerHost(
          settings,
          {
            name: basename(project.cwd).trim() || folder.name || "Project",
            address: endpoint.address,
            connectionToken: host.token,
          },
          signal,
          mode !== "restore",
        );
        signal.throwIfAborted();
        await this.save({
          active: true,
          folder: folder.uri.toString(),
          project: project.folderId,
          listenerPort: port,
          manualEditorPort: endpoint.method === "manual" ? endpoint.port : undefined,
          manualListenerPort: endpoint.method === "manual" ? host.port : undefined,
        });
        return registration;
      });
      await checkWorkspace(scope.signal);
      scope.signal.throwIfAborted();
      const ready = { scope, folder, project, host, profile, endpoint, registration, settings };
      this.connection = ready;
      this.connecting = false;
      this.render();
      monitor = this.watchConnection(ready, checkWorkspace);
      this.log(
        `Pi ${host.reused ? "reused" : "started"} in ${this.environmentLabel}: ${project.cwd}\nListener: ${LOOPBACK}:${host.port}; editor: ${endpoint.address} (${endpoint.method}); ${host.health.modelCount} model(s).`,
      );
      if (host.reused && mode === "restart")
        void vscode.window.showInformationMessage("Another window is using this host, so Pi left it running.");
      if (
        this.saved.agentsAddress &&
        (this.saved.agentsAddress !== endpoint.address || this.saved.agentsToken !== fingerprint(host.token))
      )
        this.commandNotice(
          vscode.window.showWarningMessage,
          "Pi's address or token changed. Remove the old entry in Agents, then run Pi: Set Up Agents Window.",
        );
      if (mode !== "restore" || host.health.modelCount === 0) this.showReady(ready);
    } finally {
      this.connecting = false;
      if (this.connection?.scope !== scope) await this.disconnect(scope);
    }
  }

  private watchConnection(
    { scope, settings, registration }: Connection,
    checkWorkspace: (signal: AbortSignal) => Promise<void>,
  ) {
    let pending = false;
    let warnedAboutSync = false;
    // A busy window or a lock held by another window shouldn't unregister Pi on the first miss.
    const streak = new FailureStreak();
    const timer = setInterval(() => {
      if (pending || scope.signal.aborted) return;
      pending = true;
      void scope
        .run(async (signal) => {
          await checkWorkspace(signal);
          await settings.renew(registration, signal);
          const unsafe = Boolean(this.saved.agentsAddress && !(await settings.isExcluded(AGENTS_HOSTS_KEY)));
          if (unsafe && !warnedAboutSync) {
            this.commandNotice(
              vscode.window.showWarningMessage,
              "Settings Sync may copy your Agents token. Run Pi: Set Up Agents Window or remove the entry in Agents.",
            );
          }
          warnedAboutSync = unsafe;
          streak.ok();
        })
        .catch((error: unknown) => {
          if (streak.fail()) this.invalidate(scope, error);
        })
        .finally(() => {
          pending = false;
        });
    }, 4_000);
    return timer.unref();
  }

  private install(node: string, replace: boolean) {
    return vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Installing Pi…", cancellable: true },
      async (_progress, cancellation) => {
        const cancel = new AbortController();
        const subscription = cancellation.onCancellationRequested(() => cancel.abort());
        if (cancellation.isCancellationRequested) cancel.abort();
        const signal = AbortSignal.any([this.lifetime.signal, cancel.signal]);
        try {
          signal.throwIfAborted();
          await this.runtime.withInstallation(signal, async (signal) => {
            if (!replace && (await this.runtime.installed())) return;
            if (!replace) await assertRuntimeIdle(this.runtime.storage, signal);
            await this.runtime.install(
              node,
              signal,
              replace
                ? async () => {
                    await this.disconnect();
                    await assertRuntimeIdle(this.runtime.storage, signal);
                  }
                : undefined,
            );
          });
          return true;
        } catch (error) {
          if (!cancel.signal.aborted || this.lifetime.signal.aborted) throw error;
          return false;
        } finally {
          subscription.dispose();
        }
      },
    );
  }

  private showReady(connection: Connection) {
    const open = () => vscode.commands.executeCommand("workbench.action.chat.open");
    if (connection.host.health.modelCount === 0) {
      this.commandNotice(vscode.window.showWarningMessage, "No models are available yet. Run Pi: Sign In.");
    } else {
      this.notice(
        vscode.window.showInformationMessage(
          `Select Pi [${connection.registration.name}] in the Chat agent picker to work in ${connection.project.cwd}.`,
          "Open Chat",
          COMMANDS.setUpAgents,
        ),
        {
          "Open Chat": open,
          [COMMANDS.setUpAgents]: () => vscode.commands.executeCommand(commandId("setUpAgents")),
        },
      );
    }
  }

  private async assertProjectFolder(folder: vscode.WorkspaceFolder, project: Project) {
    if (!hasFolder(folder) || (await realpath(folder.uri.fsPath).catch(() => undefined)) !== project.cwd)
      throw new PiError("Pi's folder changed. Run Pi: Restart Host to choose it again.");
  }

  private connectionUI() {
    const current = this.connection;
    if (!current) throw new PiError("Pi isn't running in this window. Run Pi: Set Up Chat first.");
    const { folder, project, host, scope, registration, settings } = current;
    return {
      folder,
      registration,
      listener: {
        port: host.port,
        token: registration.connectionToken,
        directory: host.health.defaultDirectory,
        signal: scope.signal,
      },
      settings,
      assertCurrent: async () => {
        if (current !== this.connection || scope.signal.aborted || !hasFolder(folder))
          throw new PiError("The Pi host changed. Run Pi: Restart Host and try again.");
        checkForwarding();
        await this.assertProjectFolder(folder, project);
        await settings.assertCurrent(registration);
        scope.signal.throwIfAborted();
      },
    };
  }

  private async agentsWindow() {
    checkChat();
    if (!this.connection) await this.connect("setup");
    if (this.connection)
      await setupAgentsWindow(this.connectionUI(), this.saved.agentsAddress, (address, token) =>
        this.save({ agentsAddress: address, agentsToken: fingerprint(token) }),
      );
  }

  private async managedProfile() {
    const settings = this.connection?.settings ?? (await DesktopSettings.open(this.context.globalState, false));
    return new ManagedProfile(this.context.secrets, settings.shared);
  }

  private async signIn() {
    checkTrust();
    const folder = this.connection?.folder ?? (await selectFolder(this.saved.folder, true));
    if (!folder) return;
    if (!(await this.runtime.installed())) throw new PiError("Pi isn't installed here yet. Run Pi: Set Up Chat first.");
    const signal = this.lifetime.signal;
    const { node } = await findNode(this.runtime.storage, signal);
    const profile = agentDirectory();
    const managed = profile ? undefined : await this.managedProfile();
    // Pi signs in to a throwaway profile; the extension then takes the credentials into secret storage.
    const directory = profile ?? (await this.loginProfile(managed!));
    let handedOff = false;
    try {
      const providers = await this.runtime.loginProviders(node, directory, signal).catch(() => []);
      signal.throwIfAborted();
      const login = await chooseLogin(providers);
      if (!login) return;
      signal.throwIfAborted();
      checkTrust();
      if (!hasFolder(folder)) throw new PiError("Reopen the project folder to sign in.");
      const terminal = vscode.window.createTerminal({
        name: "Pi Login",
        cwd: folder.uri,
        shellPath: node,
        shellArgs: [this.runtime.piCli, ...login.args],
        env: { NODE_OPTIONS: null, NODE_PATH: null, PI_CODING_AGENT_DIR: directory },
      });
      if (managed) {
        const closed = vscode.window.onDidCloseTerminal((closing) => {
          if (closing !== terminal) return;
          closed.dispose();
          void this.enqueue(() => this.importLogin(directory, managed));
        });
        this.context.subscriptions.push(closed);
        handedOff = true;
      }
      terminal.show();
      const steps = login.manual ? "Run /login in the Pi terminal" : "Finish signing in in the Pi terminal";
      if (managed) void vscode.window.showInformationMessage(`${steps}, then exit Pi or close the terminal.`);
      else this.commandNotice(vscode.window.showInformationMessage, `${steps}, then run Pi: Restart Host.`);
    } finally {
      if (managed && !handedOff) await this.discardLogin(directory);
    }
  }

  private async loginProfile(managed: ManagedProfile) {
    for (const name of await readdir(this.runtime.storage)) {
      const path = join(this.runtime.storage, name);
      // A window that closed mid-login can leave one behind.
      if (name.startsWith("login-") && Date.now() - (await stat(path)).mtimeMs > 86_400_000)
        await rm(path, { recursive: true, force: true });
    }
    const directory = await mkdtemp(join(this.runtime.storage, "login-"));
    this.logins.add(directory);
    await writeManagedProfile(directory, await managed.files());
    return directory;
  }

  private async discardLogin(directory: string) {
    this.logins.delete(directory);
    await rm(directory, { recursive: true, force: true });
  }

  private async importLogin(directory: string, managed: ManagedProfile) {
    try {
      const text = await readFile(join(directory, "auth.json"), "utf8").catch(() => undefined);
      const signedIn: unknown = text ? JSON.parse(text) : {};
      if (!isRecord(signedIn) || !Object.keys(signedIn).length) return;
      await managed.update((auth) => ({ ...auth, ...signedIn }), this.lifetime.signal);
      this.offerRestart("Pi saved your sign-in for every workspace.");
    } finally {
      await this.discardLogin(directory);
    }
  }

  private async signOut() {
    checkTrust();
    if (agentDirectory())
      throw new PiError("Pi uses the profile in piAgent.profileDirectory. Sign out with Pi in that profile.");
    const managed = await this.managedProfile();
    const providers = await managed.providers(this.lifetime.signal);
    if (!providers.length) {
      void vscode.window.showInformationMessage("Pi isn't signed in to any provider.");
      return;
    }
    const provider = await vscode.window.showQuickPick(providers, {
      title: "Sign Out",
      placeHolder: "Choose a provider to sign out of in every workspace",
    });
    if (!provider) return;
    await managed.update(
      (auth) => Object.fromEntries(Object.entries(auth).filter(([id]) => id !== provider)),
      this.lifetime.signal,
    );
    this.offerRestart(`Pi signed out of ${provider}.`);
  }

  /**
   * Pi only removes Chat entries it can prove it wrote. When another entry is in the way and no running
   * window owns it, the person decides, because an entry they wrote may matter to them.
   */
  private async registerHost(settings: DesktopSettings, host: Host, signal: AbortSignal, interactive: boolean) {
    try {
      return await settings.register(host, signal);
    } catch (error) {
      if (!(error instanceof RegistrationConflict)) throw error;
      if (!interactive) throw new PiError(`${error.message} Run Pi: Set Up Chat to choose whether to replace it.`);
      const replace = "Replace Entry";
      const them = error.entries.length === 1 ? "it" : "them";
      const listed = error.entries.map(({ name, address }) => `"${name}" at ${address}`).join("\n");
      const choice = await vscode.window.showWarningMessage(
        "A Chat host entry is in Pi's way.",
        {
          modal: true,
          detail: `${listed}\n\nNo running Pi window owns ${them}. It's probably left over from an earlier Pi version or a window that closed unexpectedly. Replacing ${them} removes ${them} from User Settings.`,
        },
        replace,
      );
      if (choice !== replace) throw new PiError("Pi wasn't set up because a Chat host entry is in the way.");
      signal.throwIfAborted();
      return settings.register(host, signal, new Set(error.entries.map(({ key }) => key)));
    }
  }

  private async importProfile() {
    checkTrust();
    if (agentDirectory())
      throw new PiError(
        "Pi uses the profile in piAgent.profileDirectory. Clear it to import into the managed profile.",
      );
    const [source] =
      (await vscode.window.showOpenDialog({
        title: "Import Profile",
        openLabel: "Import Pi Profile",
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        defaultUri: vscode.Uri.file(join(homedir(), ".pi", "agent")),
      })) ?? [];
    if (!source) return;
    const managed = await this.managedProfile();
    const existing = await managed.providers(this.lifetime.signal);
    const replace = "Replace";
    const answer = await vscode.window.showWarningMessage(
      `Replace the managed profile's sign-ins, settings.json, and models.json with those from ${source.fsPath}?`,
      { modal: true, detail: existing.length ? `You're signed in to: ${existing.join(", ")}.` : undefined },
      replace,
    );
    if (answer !== replace) return;
    const result = await managed.copyFrom(source, this.lifetime.signal);
    this.offerRestart(
      `Pi imported ${[...result.files, ...(result.providers.length ? [`${result.providers.length} sign-in(s)`] : [])].join(", ")}.`,
    );
  }

  private async editProfile() {
    checkTrust();
    const custom = agentDirectory();
    const folder = custom ? vscode.Uri.file(custom) : (await this.managedProfile()).folder;
    type Item = vscode.QuickPickItem & { file?: (typeof PROFILE_FILES)[number] };
    const descriptions = {
      "settings.json": "Default model, thinking level, and other Pi settings",
      "models.json": "Custom providers and models",
    };
    const items: Item[] = PROFILE_FILES.map((file) => ({ label: file, description: descriptions[file], file }));
    items.push(
      { label: "", kind: vscode.QuickPickItemKind.Separator },
      { label: custom ? "Use the Managed Profile Instead" : "Use a Pi Profile on This Machine Instead" },
    );
    const choice = await vscode.window.showQuickPick(items, {
      title: "Edit Profile",
      placeHolder: custom ? `Pi profile at ${custom}` : "The managed Pi profile, shared by every workspace",
    });
    if (!choice) return;
    if (!choice.file) {
      await vscode.commands.executeCommand("workbench.action.openSettings", PROFILE_SETTING);
      return;
    }
    const uri = child(folder, choice.file);
    if (!(await ifPresent(vscode.workspace.fs.stat(uri)))) {
      await vscode.workspace.fs.createDirectory(folder);
      await vscode.workspace.fs.writeFile(uri, Buffer.from("{}\n", "utf8"));
    }
    this.profileFiles.add(uri.toString());
    await vscode.window.showTextDocument(uri);
  }

  private async configurePorts() {
    checkTrust();
    const fixed = this.saved.listenerPort;
    const running = this.connection?.host.port;
    const items = [
      {
        label: "Listener Port",
        description: fixed ? `${fixed}` : running ? `Automatic (now ${running})` : "Automatic",
        detail: "The port Pi listens on where this workspace runs.",
        run: () => this.changePort(),
      },
    ];
    if (vscode.env.remoteName)
      items.push({
        label: "Port Forwarding",
        description: this.saved.manualEditorPort ? `Manual (${this.saved.manualEditorPort})` : "Automatic",
        detail: "How VS Code on your computer reaches Pi.",
        run: () => this.changeForwarding(),
      });
    const choice = await vscode.window.showQuickPick(items, { title: COMMANDS.configurePorts });
    await choice?.run();
  }

  private async changePort() {
    const port = await askPort(
      {
        title: "Listener Port",
        value: (this.connection?.host.port ?? this.saved.listenerPort)?.toString(),
        prompt: "Pi keeps this port from now on. Change it only if you need a fixed port.",
      },
      this.lifetime.signal,
    );
    if (port === undefined) return;
    if (port === this.connection?.host.port) {
      if (port !== this.saved.listenerPort) await this.save({ listenerPort: port });
      return;
    }
    await this.connect("restart", "saved", port);
  }

  private async changeForwarding() {
    const choice = await vscode.window.showQuickPick(
      [
        { label: "Automatic", description: "Recommended", mode: "automatic" as const },
        { label: "Manual", description: "Forward the port yourself and enter it", mode: "manual" as const },
      ],
      { title: "Port Forwarding" },
    );
    if (choice) await this.connect("restart", choice.mode);
  }

  private async diagnostics() {
    const report = await this.buildReport();
    this.log(report.summary);
    this.output.show(true);
    const copy = "Copy Report for Bug Report";
    const choice = await vscode.window.showInformationMessage(
      "Pi's diagnostics are in the Pi output. Tokens are left out of the copied report.",
      copy,
    );
    if (choice === copy) {
      await vscode.env.clipboard.writeText(report.full);
      void vscode.window.showInformationMessage("Copied. Paste it into your bug report.");
    }
  }

  /** What's needed to understand a failure, with connection tokens removed so it's safe to paste. */
  private async buildReport() {
    const current = this.connection;
    const summary = [
      `Environment: VS Code ${vscode.version}, ${this.environmentLabel}, trusted: ${vscode.workspace.isTrusted}.`,
      `Managed runtime: ${(await this.runtime.installed()) ? RUNTIME_LABEL : "not installed or doesn't match"}. Storage: ${this.runtime.storage}`,
      ...(await this.runtime.installedPackages()).map((line) => `Installed: ${line}`),
      `Pi profile: ${agentDirectory() ?? `managed (${this.runtime.managedProfile}; sign-ins in VS Code's secret storage)`}`,
      current
        ? `Project: ${current.folder.uri.fsPath}\nChat history: ${current.project.history}\nListener: ${LOOPBACK}:${current.host.port}. Chat host: ${current.registration.name} at ${current.registration.address} (${current.endpoint.method}).`
        : "Pi isn't running in this window.",
      this.saved.agentsAddress
        ? `Last address copied for Agents: ${this.saved.agentsAddress}. Verify the entry in the Agents window.`
        : "To use this host in Agents, run Pi: Set Up Agents Window.",
      `Setup guide: ${GUIDE}`,
      "The agent picker selects the host's project when no folder is sent. The host rejects a conflicting folder. Pi checks the workspace listener, not the forwarded port.",
    ].join("\n");
    const state = [
      `Extension: ${this.context.extension?.packageJSON?.version ?? "unknown"}`,
      `Auto start: ${autoStart()}; connected: ${Boolean(current)}; connecting: ${this.connecting}; saved active: ${Boolean(this.saved.active)}`,
      `Remote: ${vscode.env.remoteName ?? "none"}`,
    ].join("\n");
    const tokens = [current?.registration.connectionToken, current?.host.token].filter((t): t is string => !!t);
    const strip = (text: string) => redact(tokens.reduce((out, token) => out.split(token).join("<redacted>"), text));
    const full = strip(`# Pi diagnostics\n\n${state}\n\n${summary}\n\n## Recent log\n\n${this.recent.join("\n")}\n`);
    return { summary, full };
  }

  private async disconnectWorkspace() {
    checkTrust();
    const choice = await vscode.window.showWarningMessage(
      "Disconnect Pi from this workspace?",
      {
        modal: true,
        detail:
          "Pi stops starting in this workspace. Your sign-ins and chats stay. Other windows can keep using Pi. When the last window disconnects, Pi removes its Chat entry unless you edited it. Remove any Agents entry yourself.",
      },
      "Disconnect",
      "Disconnect and Uninstall Runtime",
    );
    if (!choice) return;
    await this.save({ active: false, consent: false, manualEditorPort: undefined, manualListenerPort: undefined });
    if (this.scope) await this.disconnect(this.scope, true);
    else {
      const folder = vscode.workspace.workspaceFolders?.find((item) => item.uri.toString() === this.saved.folder);
      if (folder && this.saved.project) {
        const project = await this.openProject(folder);
        if (project.folderId === this.saved.project) await project.forget(this.lifetime.signal);
      }
      const settings = await DesktopSettings.open(this.context.globalState, false).catch(() => undefined);
      await settings?.remove();
    }
    if (choice === "Disconnect and Uninstall Runtime") {
      await this.runtime.withInstallation(this.lifetime.signal, async (signal) => {
        await assertRuntimeIdle(this.runtime.storage, signal);
        await this.runtime.uninstall();
      });
    }
    this.log("Pi disconnected in this window.");
  }

  async deactivate() {
    this.lifetime.abort();
    await Promise.allSettled([...this.logins].map((directory) => this.discardLogin(directory)));
    await this.disconnect().catch(() => {});
  }
}

let extension: PiExtension | undefined;
export function activate(context: vscode.ExtensionContext) {
  extension = new PiExtension(context);
  extension.activate();
}
export function deactivate() {
  return extension?.deactivate();
}
