import { mkdir, realpath } from "node:fs/promises";
import * as vscode from "vscode";
import { COMMANDS, commandId, mentionedCommands, type Command } from "#/commands";
import { LOOPBACK, PiError, sha256 } from "#/common";
import { HostLifecycle } from "#/host/lifecycle";
import { writeProfileFiles } from "#/host/profile";
import { findNode, Runtime } from "#/host/runtime";
import { AHP_VERSION, PI_VERSION } from "#/host/versions";
import { assertRuntimeIdle, forgetWorkspace, WorkspaceHost, type RunningHost } from "#/host/workspace-host";
import { setUpAgentsWindow } from "#/vscode/agents-window";
import { apiState, offerToEnableApi, offerToQuit } from "#/vscode/api";
import { PROPOSAL } from "#/vscode/argv";
import { pickAndDeleteSession } from "#/vscode/delete-session";
import { FORWARDING_SETTING, type EditorEndpoint } from "#/vscode/forwarding";
import { ManagedProfile } from "#/vscode/managed-profile";
import { askForwardedPort, askPort, checkForwarding, editorEndpoint, type ForwardingPreference } from "#/vscode/ports";
import { customProfile, PROFILE_SETTING, ProfileCommands } from "#/vscode/profile";
import {
  checkEnvironment,
  checkTrust,
  hasFolder,
  readPreferences,
  selectFolder,
  workspaceIdentity,
  type Preferences,
} from "#/vscode/workspace";

const GUIDE = "https://github.com/eliasbenb/pi-vscode-agent#get-started";
const PREFERENCES = "pi.workspace";
const NO_PROMPT = "pi.noSetupPrompt";
/** The workspace whose setup enabled the API. It finishes setting up once VS Code restarts. */
const RESUME_SETUP = "pi.resumeSetup";
const AUTO_START_SETTING = "piAgent.autoStart";
const RUNTIME_LABEL = `pi-ahp ${AHP_VERSION} / Pi ${PI_VERSION}`;
const API_DISABLED = `Pi can't join Chat until VS Code enables its ${PROPOSAL} API for Pi.`;
const LOG_LINES = 200;

type ConnectMode = "setup" | "restore" | "restart" | "update";

interface Connection {
  scope: HostLifecycle;
  workspace: WorkspaceHost;
  /** The workspace's name, which Chat shows in brackets after Pi. */
  name: string;
  folder: vscode.WorkspaceFolder;
  host: RunningHost;
  /** The custom profile the host started with, if any. */
  profile: string | undefined;
  endpoint: EditorEndpoint;
}

/** Tokens and secrets are 43 base64url characters. */
const redact = (text: string) => text.replace(/[A-Za-z0-9_-]{43}/g, "<redacted>");

const autoStart = () => vscode.workspace.getConfiguration().get<boolean>(AUTO_START_SETTING) !== false;

const environment = () => `${vscode.env.remoteName ?? "local"} (${process.platform}/${process.arch})`;

class PiExtension {
  private readonly runtime: Runtime;
  private readonly profiles: ProfileCommands;
  /** VS Code reads argv.json only when it starts, so this can't change while the extension runs. */
  private readonly api = apiState();
  private readonly lifetime = new AbortController();
  private readonly output = vscode.window.createOutputChannel("Pi");
  private readonly recentLog: string[] = [];
  private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  private readonly contexts = new Map<string, boolean>();
  private queue = Promise.resolve();
  private saved: Preferences;
  private scope?: HostLifecycle;
  private connection?: Connection;
  private connecting = false;
  /** argv.json lists Pi now, but VS Code hasn't restarted to read it. */
  private restartPending = false;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.runtime = new Runtime(context.globalStorageUri.fsPath);
    this.saved = readPreferences(context.workspaceState.get(PREFERENCES));
    this.profiles = new ProfileCommands(context, this.runtime, this.lifetime.signal, {
      notify: (message) => this.commandNotice(vscode.window.showInformationMessage, message),
      report: (error) => this.report(error),
    });
  }

  activate() {
    const command = (id: Command, run: () => Promise<void>) =>
      vscode.commands.registerCommand(commandId(id), () => this.enqueue(run));
    this.context.subscriptions.push(
      this.output,
      this.status,
      command("setUp", () => this.connect("setup")),
      command("setUpAgents", () => this.agentsWindow()),
      command("signIn", () => this.profiles.signIn()),
      command("signOut", () => this.profiles.signOut()),
      command("editProfile", () => this.profiles.editProfile()),
      command("importProfile", () => this.profiles.importProfile()),
      command("restartHost", () => this.connect("restart")),
      command("reinstallRuntime", () => this.connect("update")),
      command("configurePorts", () => this.configurePorts()),
      command("deleteSession", () => pickAndDeleteSession(this.chatHost())),
      command("showDiagnostics", () => this.diagnostics()),
      command("disconnect", () => this.disconnectWorkspace()),
      this.profiles.watchSaves(),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        const connection = this.connection;
        if (connection && !hasFolder(connection.folder))
          this.invalidate(
            connection.scope,
            new PiError("Pi's folder was removed. Run Pi: Restart Host to choose another one."),
          );
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        const connection = this.connection;
        if (connection && event.affectsConfiguration(FORWARDING_SETTING)) {
          try {
            checkForwarding();
          } catch (error) {
            this.invalidate(connection.scope, error);
          }
        }
        if (connection && event.affectsConfiguration(PROFILE_SETTING)) this.onProfileChange(connection);
        if (event.affectsConfiguration(AUTO_START_SETTING)) this.render();
      }),
    );
    this.render();
    if (!vscode.workspace.workspaceFolders?.length || !vscode.workspace.isTrusted) return;
    if (this.api === "enabled" && this.resumesSetup()) {
      void this.context.globalState.update(RESUME_SETUP, undefined);
      void this.enqueue(() => this.connect("setup"));
    } else if (this.saved.active) {
      if (this.api !== "enabled")
        this.commandNotice(vscode.window.showWarningMessage, `${API_DISABLED} Run Pi: Set Up Chat.`);
      else if (autoStart()) void this.enqueue(() => this.connect("restore"));
    } else if (!this.context.globalState.get(NO_PROMPT)) {
      this.notice(vscode.window.showInformationMessage("Use Pi in Chat?", COMMANDS.setUp, "Don't Ask Again"), {
        [COMMANDS.setUp]: () => vscode.commands.executeCommand(commandId("setUp")),
        "Don't Ask Again": () => this.context.globalState.update(NO_PROMPT, true),
      });
    }
  }

  async deactivate() {
    this.lifetime.abort();
    await this.profiles.dispose();
    await this.disconnect().catch(() => {});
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

  /** The status bar says whether Pi is running in this window, and offers the next step. */
  private render() {
    const connection = this.connection;
    this.setContext("piAgent.connected", Boolean(connection));
    this.setContext("piAgent.enabled", Boolean(connection || this.saved.active));
    const status = this.status;
    const show = (badge: string | undefined, tooltip: string, command: string | vscode.Command, warning = false) => {
      status.text = badge ? `$(pi-logo) $(${badge})` : "$(pi-logo)";
      status.tooltip = tooltip;
      status.command = command;
      status.backgroundColor = warning ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
      status.show();
    };
    if (connection) {
      const models = connection.host.health.modelCount;
      const details = [
        `Workspace: ${connection.name}`,
        `Folder: ${connection.workspace.cwd}`,
        `Models: ${models}`,
        `Profile: ${connection.profile ?? "managed by the extension"}`,
        `Environment: ${environment()}`,
        `Runtime: ${RUNTIME_LABEL}`,
      ].join("\n");
      if (models)
        show(undefined, `Pi is running. Click for Pi commands.\n\n${details}`, {
          title: "Pi commands",
          command: "workbench.action.quickOpen",
          arguments: [">Pi: "],
        });
      else show("warning", `Pi has no models. Click to sign in.\n\n${details}`, commandId("signIn"), true);
    } else if (this.connecting) show("sync~spin", "Pi is starting.", commandId("showDiagnostics"));
    else if (this.restartPending)
      show("debug-restart", "Quit and reopen VS Code to finish enabling Pi.", commandId("setUp"), true);
    else if (!this.saved.active) status.hide();
    else if (this.api !== "enabled") show("warning", `${API_DISABLED} Click to enable it.`, commandId("setUp"), true);
    else if (!autoStart())
      show(
        "debug-start",
        `Pi doesn't start by itself because ${AUTO_START_SETTING} is off. Click to start it.`,
        commandId("restartHost"),
      );
    else
      show(
        "debug-disconnect",
        "Pi isn't running in this window. Click to restart the host.",
        commandId("restartHost"),
        true,
      );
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

  /** Shows `message` with a button for each Pi command it names, so "Run Pi: Restart Host" is one click. */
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

  private log(line: string) {
    this.output.appendLine(line);
    this.recentLog.push(`${new Date().toISOString()} ${line}`);
    if (this.recentLog.length > LOG_LINES) this.recentLog.splice(0, this.recentLog.length - LOG_LINES);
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

  /** A running host keeps the profile it started with. Restarting could end turns in progress, so ask first. */
  private onProfileChange(connection: Connection) {
    let next: string | undefined;
    try {
      next = customProfile();
    } catch (error) {
      return this.report(error);
    }
    if (next !== connection.profile && this.connection === connection)
      this.commandNotice(
        vscode.window.showInformationMessage,
        "Pi keeps using its previous profile until the host restarts. Run Pi: Restart Host to apply it.",
      );
  }

  private invalidate(scope: HostLifecycle, error: unknown) {
    if (this.scope !== scope || scope.signal.aborted) return;
    this.report(error);
    void this.disconnect(scope).catch((failure: unknown) => this.report(failure));
  }

  private async disconnect(scope = this.scope) {
    if (!scope) return;
    if (this.connection?.scope === scope) this.connection = undefined;
    this.render();
    try {
      await scope.close();
    } finally {
      if (this.scope === scope) this.scope = undefined;
    }
  }

  /** The workspace's identity, or undefined for a window with none, such as an unsaved workspace. */
  private identityIfAny() {
    try {
      return workspaceIdentity().uri;
    } catch {
      return undefined;
    }
  }

  private resumesSetup() {
    const identity = this.identityIfAny();
    return identity !== undefined && this.context.globalState.get(RESUME_SETUP) === identity;
  }

  /** Whether Pi can register its host now. If not, offers to enable the API, which takes a restart of VS Code. */
  private async requireApi(interactive: boolean, workspace: string) {
    if (this.api === "enabled") return true;
    if (this.api === "unsupported")
      throw new PiError("This version of VS Code can't add Pi to Chat. Update VS Code, then try again.");
    if (!interactive) return false;
    if (!this.restartPending) {
      if (!(await offerToEnableApi(this.context.extension.id))) return false;
      await this.context.globalState.update(RESUME_SETUP, workspace);
      this.restartPending = true;
      this.render();
    }
    await offerToQuit();
    return false;
  }

  private async connect(mode: ConnectMode, forwarding: ForwardingPreference = "saved", port = this.saved.listenerPort) {
    const interactive = mode !== "restore";
    checkEnvironment();
    const identity = workspaceIdentity();
    if (!(await this.requireApi(interactive, identity.uri))) return;
    checkForwarding();
    if (mode === "setup" && this.connection) return this.showReady(this.connection);
    const folder = await selectFolder(this.saved.folder, interactive);
    if (!folder) return;
    const workspace = await WorkspaceHost.open(this.runtime, identity.uri, folder.uri.fsPath);
    const current = this.connection;
    const currentPort = current && (port === undefined || port === current.host.port) ? current.host.port : undefined;
    // Ask for the forward of a port Pi keeps before restarting it, so that cancelling leaves Pi running.
    const manual =
      forwarding === "manual" && currentPort
        ? await askForwardedPort(currentPort, this.manualForward(currentPort), this.lifetime.signal)
        : undefined;
    if (forwarding === "manual" && currentPort && manual === undefined) return;
    const custom = customProfile();
    await mkdir(this.runtime.storage, { recursive: true, mode: 0o700 });
    const node = await findNode(this.runtime.storage, this.lifetime.signal);
    const install = mode === "update" || !(await this.runtime.installed());
    if (install && !(await this.confirmInstall(mode === "update"))) return;
    const profile = custom ?? (await ManagedProfile.open(this.context, interactive));
    if (install && !(await this.install(node, mode === "update"))) return;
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
            await this.assertFolder(folder, workspace);
            if (typeof profile !== "string")
              await writeProfileFiles(this.runtime.managedProfile, await profile.files());
            return (scope.host = await workspace.start({
              node,
              preload: this.context.asAbsolutePath("dist/host-preload.mjs"),
              profile,
              port,
              remote: Boolean(vscode.env.remoteName),
              signal,
              onFailure: (error) => this.invalidate(scope, error),
            }));
          }),
      );
      const endpoint = await editorEndpoint(
        host.port,
        {
          preference: forwarding,
          saved: this.manualForward(host.port),
          manual: host.port === currentPort ? manual : undefined,
          interactive,
        },
        scope.signal,
      );
      if (!endpoint) return;
      const connection: Connection = { scope, workspace, name: identity.name, folder, host, profile: custom, endpoint };
      await scope.run(async () => {
        await this.assertFolder(folder, workspace);
        await this.register(connection, { listenerPort: port });
      });
      scope.signal.throwIfAborted();
      this.connection = connection;
      this.connecting = false;
      this.render();
      this.log(
        `Pi started in ${environment()} for ${identity.uri}: ${workspace.cwd}\nListener: ${LOOPBACK}:${host.port}; editor: ${endpoint.address} (${endpoint.method}); ${host.health.modelCount} model(s).`,
      );
      this.checkAgentsEntry(connection);
      if (interactive || host.health.modelCount === 0) this.showReady(connection);
    } finally {
      this.connecting = false;
      if (this.connection?.scope !== scope) await this.disconnect(scope);
    }
  }

  /** Adds the host to this window's Chat, replacing its previous address. No other window lists it. */
  private async register(connection: Connection, preferences: Preferences = {}) {
    const { scope, host, endpoint } = connection;
    scope.registration?.dispose();
    scope.registration = vscode.chat.registerRemoteAgentHost({
      name: connection.name,
      address: endpoint.address,
      connectionToken: host.token,
    });
    const manual = endpoint.method === "manual";
    await this.save({
      ...preferences,
      active: true,
      folder: connection.folder.uri.toString(),
      manualEditorPort: manual ? endpoint.port : undefined,
      manualListenerPort: manual ? host.port : undefined,
    });
  }

  /** The port the person forwarded `port` to, if they did. */
  private manualForward(port: number) {
    return this.saved.manualListenerPort === port ? this.saved.manualEditorPort : undefined;
  }

  private checkAgentsEntry({ endpoint, host }: Connection) {
    const { agentsAddress, agentsToken } = this.saved;
    if (agentsAddress && (agentsAddress !== endpoint.address || agentsToken !== sha256(host.token)))
      this.commandNotice(
        vscode.window.showWarningMessage,
        "Pi's address or token changed. Remove the old entry in Agents, then run Pi: Set Up Agents Window.",
      );
  }

  private async assertFolder(folder: vscode.WorkspaceFolder, workspace: WorkspaceHost) {
    if (!hasFolder(folder) || (await realpath(folder.uri.fsPath).catch(() => undefined)) !== workspace.cwd)
      throw new PiError("Pi's folder changed. Run Pi: Restart Host to choose it again.");
  }

  private async confirmInstall(reinstall: boolean) {
    const action = reinstall ? "Reinstall" : "Install";
    const answer = await vscode.window.showInformationMessage(
      `${action} Pi in ${vscode.env.remoteName ?? "this environment"}?`,
      {
        modal: true,
        detail: `${RUNTIME_LABEL}\nInstall in: ${this.runtime.directory}\n\n${reinstall ? "Close or disconnect the other Pi windows before reinstalling." : "Other workspaces in this environment share this install."}`,
      },
      action,
    );
    return answer === action;
  }

  /** Returns false if the person cancelled. */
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
            if (!replace) await assertRuntimeIdle(this.runtime);
            const stopPi = async () => {
              await this.disconnect();
              await assertRuntimeIdle(this.runtime);
            };
            await this.runtime.install(node, signal, replace ? stopPi : undefined);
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
    if (connection.host.health.modelCount === 0)
      return this.commandNotice(vscode.window.showWarningMessage, "No models are available yet. Run Pi: Sign In.");
    this.notice(
      vscode.window.showInformationMessage(
        `Select Pi [${connection.name}] in the Chat agent picker. New chats start in ${connection.workspace.cwd}.`,
        "Open Chat",
        COMMANDS.setUpAgents,
      ),
      {
        "Open Chat": () => vscode.commands.executeCommand("workbench.action.chat.open"),
        [COMMANDS.setUpAgents]: () => vscode.commands.executeCommand(commandId("setUpAgents")),
      },
    );
  }

  /** The running host, for commands that talk to it. They call `assertCurrent` between steps. */
  private chatHost() {
    const connection = this.connection;
    if (!connection) throw new PiError("Pi isn't running in this window. Run Pi: Set Up Chat first.");
    const { scope, host } = connection;
    return {
      name: connection.name,
      address: connection.endpoint.address,
      listener: { port: host.port, token: host.token, signal: scope.signal },
      assertCurrent: () => {
        if (connection !== this.connection || scope.signal.aborted)
          throw new PiError("The Pi host changed. Run Pi: Restart Host and try again.");
        checkForwarding();
      },
    };
  }

  private async agentsWindow() {
    if (!this.connection) await this.connect("setup");
    if (!this.connection) return;
    const host = this.chatHost();
    await setUpAgentsWindow(host, this.saved.agentsAddress, () =>
      this.save({ agentsAddress: host.address, agentsToken: sha256(host.listener.token) }),
    );
  }

  private async configurePorts() {
    checkTrust();
    const fixed = this.saved.listenerPort;
    const running = this.connection?.host.port;
    const manual = running && this.manualForward(running);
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
        description: manual ? `Manual (${manual})` : "Automatic",
        detail: "How VS Code on your computer reaches Pi.",
        run: () => this.changeForwarding(),
      });
    const choice = await vscode.window.showQuickPick(items, { title: COMMANDS.configurePorts });
    await choice?.run();
  }

  private async changePort() {
    const running = this.connection?.host.port;
    const port = await askPort(
      {
        title: "Listener Port",
        value: (running ?? this.saved.listenerPort)?.toString(),
        prompt: "Pi keeps this port from now on. Change it only if you need a fixed port.",
      },
      this.lifetime.signal,
    );
    if (port === undefined) return;
    if (port === running) await this.save({ listenerPort: port });
    else await this.connect("restart", "saved", port);
  }

  private async changeForwarding() {
    const choice = await vscode.window.showQuickPick(
      [
        { label: "Automatic", description: "Recommended", forwarding: "automatic" as const },
        { label: "Manual", description: "Forward the port yourself and enter it", forwarding: "manual" as const },
      ],
      { title: "Port Forwarding" },
    );
    if (choice) await this.connect("restart", choice.forwarding);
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
    if (choice !== copy) return;
    await vscode.env.clipboard.writeText(report.full);
    void vscode.window.showInformationMessage("Copied. Paste it into your bug report.");
  }

  private async buildReport() {
    const connection = this.connection;
    const api = {
      enabled: "enabled",
      disabled: this.restartPending ? "listed in argv.json; restart VS Code" : "not enabled; run Pi: Set Up Chat",
      unsupported: "missing from this VS Code",
    }[this.api];
    let identity: string;
    try {
      identity = workspaceIdentity().uri;
    } catch (error) {
      identity = error instanceof PiError ? error.message : String(error);
    }
    const installed = await this.runtime.installed();
    const running = connection && [
      `Folder: ${connection.workspace.cwd}`,
      `Workspace storage: ${connection.workspace.directory}`,
      `Listener: ${LOOPBACK}:${connection.host.port}`,
      `Chat host: ${connection.name} at ${connection.endpoint.address} (${connection.endpoint.method}), in this window only.`,
    ];
    const summary = [
      `Environment: VS Code ${vscode.version}, ${environment()}, trusted: ${vscode.workspace.isTrusted}.`,
      `Chat API (${PROPOSAL}): ${api}.`,
      `Workspace: ${identity}`,
      `Managed runtime: ${installed ? RUNTIME_LABEL : "not installed or doesn't match"}. Storage: ${this.runtime.storage}`,
      ...(await this.runtime.installedPackages()).map((line) => `Installed: ${line}`),
      `Pi profile: ${customProfile() ?? `managed (${this.runtime.managedProfile}; sign-ins in VS Code's secret storage)`}`,
      ...(running ?? ["Pi isn't running in this window."]),
      this.saved.agentsAddress
        ? `Last address copied for Agents: ${this.saved.agentsAddress}. Verify the entry in the Agents window.`
        : "To use this host in Agents, run Pi: Set Up Agents Window.",
      `Setup guide: ${GUIDE}`,
    ].join("\n");
    const state = [
      `Extension: ${(this.context.extension.packageJSON as { version?: string }).version ?? "unknown"}`,
      `Auto start: ${autoStart()}; connected: ${Boolean(connection)}; connecting: ${this.connecting}; saved active: ${Boolean(this.saved.active)}`,
      `Remote: ${vscode.env.remoteName ?? "none"}`,
    ].join("\n");
    const token = connection?.host.token;
    const full = `# Pi diagnostics\n\n${state}\n\n${summary}\n\n## Recent log\n\n${this.recentLog.join("\n")}\n`;
    return { summary, full: redact(token ? full.replaceAll(token, "<redacted>") : full) };
  }

  private async disconnectWorkspace() {
    checkTrust();
    const uninstall = "Disconnect and Uninstall Runtime";
    const choice = await vscode.window.showWarningMessage(
      "Disconnect Pi from this workspace?",
      {
        modal: true,
        detail:
          "Pi stops and won't start in this workspace until you set it up again. Your sign-ins and this workspace's chats stay. Remove any Agents entry yourself.",
      },
      "Disconnect",
      uninstall,
    );
    if (!choice) return;
    await this.save({
      active: false,
      manualEditorPort: undefined,
      manualListenerPort: undefined,
      agentsAddress: undefined,
      agentsToken: undefined,
    });
    const identity = this.connection?.workspace.identity ?? this.identityIfAny();
    await this.disconnect();
    if (identity) await forgetWorkspace(this.runtime, identity, this.lifetime.signal);
    if (choice === uninstall)
      await this.runtime.withInstallation(this.lifetime.signal, async () => {
        await assertRuntimeIdle(this.runtime);
        await this.runtime.uninstall();
      });
    this.log("Pi disconnected in this window.");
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
