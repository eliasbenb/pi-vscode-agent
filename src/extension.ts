import { mkdir } from "node:fs/promises";
import * as vscode from "vscode";
import { COMMANDS, commandId, mentionedCommands, type Command } from "#/commands";
import { LOOPBACK, PiError, sha256 } from "#/common";
import { HostLifecycle } from "#/host/lifecycle";
import { MANAGED_NODE_VERSION, ManagedNode } from "#/host/managed-node";
import { type NodeTools } from "#/host/node";
import { Runtime } from "#/host/runtime";
import { RUNTIME_LABEL } from "#/host/versions";
import { assertRuntimeIdle, forgetWorkspace, WorkspaceHost, type RunningHost } from "#/host/workspace-host";
import { setUpAgentsWindow } from "#/vscode/agents-window";
import { apiState, offerToEnableApi, offerToQuit } from "#/vscode/api";
import { PROPOSAL } from "#/vscode/argv";
import { PiDashboard } from "#/vscode/dashboard";
import { pickAndDeleteSession } from "#/vscode/delete-session";
import { FORWARDING_SETTING, type EditorEndpoint } from "#/vscode/forwarding";
import { ManagedProfile } from "#/vscode/managed-profile";
import { askPort, checkForwarding, editorEndpoint, type Forwarding } from "#/vscode/ports";
import { customProfile, PROFILE_SETTING, ProfileCommands } from "#/vscode/profile";
import { PiStatus, type WindowState } from "#/vscode/status";
import {
  assertWorkspaceFolder,
  AUTO_START_SETTING,
  autoStart,
  checkEnvironment,
  checkTrust,
  environmentLabel,
  hasFolder,
  readPreferences,
  selectFolder,
  workspaceIdentity,
  type Preferences,
} from "#/vscode/workspace";

const GUIDE = "https://github.com/eliasbenb/pi-vscode-agent#get-started";
const PREFERENCES = "pi.workspace";
/** The workspace whose setup enabled the API. It finishes setting up once VS Code restarts. */
const RESUME_SETUP = "pi.resumeSetup";
const LOG_LINES = 200;

type ConnectMode = "setup" | "restore" | "restart" | "update";

interface Connection {
  scope: HostLifecycle;
  workspace: WorkspaceHost;
  /** The workspace's name, which Chat shows in brackets after Pi. */
  name: string;
  folder: vscode.Uri;
  host: RunningHost;
  node: string;
  /** The custom profile the host started with, if any. */
  profile: string | undefined;
  endpoint: EditorEndpoint;
}

/** Tokens and secrets are 43 base64url characters. */
const redact = (text: string) => text.replace(/[A-Za-z0-9_-]{43}/g, "<redacted>");

class PiExtension {
  private readonly runtime: Runtime;
  private readonly profiles: ProfileCommands;
  /** VS Code reads argv.json only when it starts, so this can't change while the extension runs. */
  private readonly api = apiState();
  private readonly lifetime = new AbortController();
  private channel?: vscode.OutputChannel;
  private readonly recentLog: string[] = [];
  private readonly status = new PiStatus();
  private readonly dashboard: PiDashboard;
  private queue = Promise.resolve();
  private saved: Preferences;
  private scope?: HostLifecycle;
  private connection?: Connection;
  private connecting = false;
  private hostProblem?: string;
  /** argv.json lists Pi now, but VS Code hasn't restarted to read it. */
  private restartPending = false;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.runtime = new Runtime(context.globalStorageUri.fsPath);
    this.saved = readPreferences(context.workspaceState.get(PREFERENCES));
    this.profiles = new ProfileCommands(context, this.runtime, this.lifetime.signal, {
      notify: (message) => this.commandNotice(vscode.window.showInformationMessage, message),
      report: (error) => this.report(error),
    });
    this.dashboard = new PiDashboard(context.extensionUri, () => this.windowState(), this.profiles);
  }

  activate() {
    const command = (id: Command, run: () => Promise<void>) =>
      vscode.commands.registerCommand(commandId(id), () => this.enqueue(run));
    this.context.subscriptions.push(
      this.status,
      this.dashboard,
      vscode.commands.registerCommand(commandId("openDashboard"), () => this.dashboard.open()),
      command("setUp", () => this.connect("setup")),
      command("setUpAgents", () => this.agentsWindow()),
      command("signIn", () => this.profiles.signIn()),
      command("signOut", () => this.profiles.signOut()),
      command("editProfile", async () => this.dashboard.openProfile()),
      command("importProfile", () => this.profiles.importProfile()),
      command("restartHost", () => this.connect("restart")),
      command("reinstallRuntime", () => this.connect("update")),
      command("configurePorts", () => this.configurePorts()),
      command("deleteSession", () => pickAndDeleteSession(this.chatHost())),
      command("showDiagnostics", () => this.diagnostics()),
      command("disconnect", () => this.disconnectWorkspace()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        const connection = this.connection;
        if (connection && !hasFolder(connection.folder))
          this.invalidate(
            connection.scope,
            new PiError("Pi's folder was removed. Run Pi: Restart Host to choose another one."),
          );
        this.render();
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        const { connection, scope } = this;
        if (scope && event.affectsConfiguration(FORWARDING_SETTING)) {
          try {
            checkForwarding();
          } catch (error) {
            this.invalidate(scope, error);
          }
        }
        if (connection && event.affectsConfiguration(PROFILE_SETTING)) this.onProfileChange(connection);
        if (event.affectsConfiguration(AUTO_START_SETTING) || event.affectsConfiguration(PROFILE_SETTING))
          this.render();
      }),
    );
    this.render();
    this.restoreOnStartup();
  }

  private restoreOnStartup() {
    if (this.api !== "enabled" || !vscode.workspace.isTrusted || !vscode.workspace.workspaceFolders?.length) return;
    const resume = this.context.globalState.get<string>(RESUME_SETUP);
    if (resume && resume === this.identityIfAny()) {
      void this.enqueue(async () => {
        await this.context.globalState.update(RESUME_SETUP, undefined);
        await this.connect("setup");
      });
    } else if (this.saved.active && autoStart()) void this.enqueue(() => this.connect("restore"), false);
  }

  async deactivate() {
    this.lifetime.abort();
    this.dashboard.dispose();
    await this.profiles.dispose();
    await this.disconnect().catch(() => {});
  }

  private async save(change: Preferences) {
    const keys = Object.keys(change) as (keyof Preferences)[];
    if (keys.every((key) => this.saved[key] === change[key])) return;
    const next = { ...this.saved, ...change };
    await this.context.workspaceState.update(PREFERENCES, next);
    this.saved = next;
    this.render();
  }

  private render() {
    this.status.render(this.windowState());
    this.dashboard.render();
  }

  private windowState(): WindowState {
    const connection = this.connection;
    return {
      enabled: Boolean(this.saved.active),
      offerSetup:
        vscode.workspace.isTrusted && this.saved.active !== false && Boolean(vscode.workspace.workspaceFolders?.length),
      api: this.api,
      restartPending: this.restartPending,
      starting: this.connecting,
      autoStart: autoStart(),
      problem: this.hostProblem,
      host: connection && {
        name: connection.name,
        cwd: connection.workspace.cwd,
        models: connection.host.health.modelCount,
        profile: connection.profile,
        listener: `${LOOPBACK}:${connection.host.port}`,
        endpoint: `${connection.endpoint.address} (${connection.endpoint.method})`,
        staleAgentsLink: this.hasStaleAgentsLink(connection),
      },
    };
  }

  private enqueue(run: () => Promise<void>, notify = true) {
    this.queue = this.queue
      .then(async () => {
        if (!this.lifetime.signal.aborted) await run();
      })
      .catch((error: unknown) => {
        const problem = this.report(error, notify);
        if (!notify) this.hostProblem = problem;
      })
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

  private get output() {
    if (!this.channel) {
      this.channel = vscode.window.createOutputChannel("Pi");
      this.context.subscriptions.push(this.channel);
    }
    return this.channel;
  }

  private log(line: string) {
    this.output.appendLine(line);
    this.recentLog.push(`${new Date().toISOString()} ${line}`);
    if (this.recentLog.length > LOG_LINES) this.recentLog.splice(0, this.recentLog.length - LOG_LINES);
  }

  private report(error: unknown, notify = true) {
    if (this.lifetime.signal.aborted) return;
    const message =
      error instanceof PiError ? error.message : "Something went wrong. Run Pi: Show Diagnostics for details.";
    const problem = redact(message);
    this.log(`Error: ${problem}`);
    if (!(error instanceof PiError))
      this.log(redact(error instanceof Error ? (error.stack ?? error.message) : String(error)));
    if (notify) this.commandNotice(vscode.window.showErrorMessage, `Pi: ${problem}`, ["showDiagnostics"]);
    return problem;
  }

  /** A running host keeps the profile it started with. Restarting could end turns in progress, so ask first. */
  private onProfileChange(connection: Connection) {
    let next: string | undefined;
    try {
      next = customProfile();
    } catch (error) {
      return this.report(error);
    }
    if (next !== connection.profile && this.connection === connection && !this.dashboard.visible)
      this.commandNotice(
        vscode.window.showInformationMessage,
        "Pi keeps using its previous profile until the host restarts. Run Pi: Restart Host to apply it.",
      );
  }

  private invalidate(scope: HostLifecycle, error: unknown, notify = true) {
    if (this.scope !== scope || scope.signal.aborted) return;
    this.hostProblem = this.report(error, notify);
    void this.disconnect(scope).catch((failure: unknown) => this.report(failure, notify));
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

  private async connect(
    mode: ConnectMode,
    { port = this.saved.listenerPort, forwarding }: { port?: number; forwarding?: Forwarding } = {},
  ) {
    checkEnvironment();
    const interactive = mode !== "restore";
    const identity = workspaceIdentity();
    if (!(await this.requireApi(interactive, identity.uri))) return;
    checkForwarding();
    if (mode === "setup" && this.connection) return;
    const folder = (await selectFolder(this.saved.folder, interactive))?.uri;
    if (!folder) return;
    const workspace = await WorkspaceHost.open(this.runtime, identity.uri, folder.fsPath);
    await assertWorkspaceFolder(folder, workspace.cwd);
    const custom = customProfile();
    const reinstall = mode === "update";
    const packages = reinstall || !(await this.runtime.installed());
    if (packages && !interactive)
      throw new PiError("Pi's runtime isn't installed here. Run Pi: Restart Host to install it.");
    await mkdir(this.runtime.storage, { recursive: true, mode: 0o700 });
    const available = await this.runtime.resolveNode(packages, this.lifetime.signal);
    this.lifetime.signal.throwIfAborted();
    const managed = available ? undefined : this.runtime.managedNode;
    const planned = available ?? managed;
    if (!planned || (managed && !(await managed.canInstall(this.lifetime.signal))))
      throw new PiError(
        "Install Node.js 24 or later with npm on this host. Automatic Node.js setup isn't supported here.",
      );
    if (managed && !interactive)
      throw new PiError("Node.js is missing. Run Pi: Restart Host to install a private copy.");
    if ((packages || managed) && !(await this.confirmInstall(packages, reinstall, managed))) return;
    const profile = custom ?? (await ManagedProfile.open(this.context, interactive));
    const tools = packages || !available ? await this.install(planned, packages, reinstall) : available;
    if (!tools) return;
    const { node } = tools;
    this.lifetime.signal.throwIfAborted();
    await this.disconnect();
    this.lifetime.signal.throwIfAborted();
    const scope = new HostLifecycle();
    this.scope = scope;
    this.connecting = true;
    this.hostProblem = undefined;
    this.render();
    try {
      const host = await scope.run(async (signal) => {
        await assertWorkspaceFolder(folder, workspace.cwd);
        if (typeof profile !== "string") await profile.syncTo(this.runtime.managedProfile, signal);
        return (scope.host = await workspace.start({
          node,
          preload: this.context.asAbsolutePath("dist/host-preload.mjs"),
          profile,
          port,
          remote: Boolean(vscode.env.remoteName),
          signal,
          onFailure: (error) => this.invalidate(scope, error, interactive || this.connection?.scope === scope),
        }));
      });
      const endpoint = await editorEndpoint(
        host.port,
        { forwarding, saved: this.manualForward(host.port), interactive },
        scope.signal,
      );
      if (!endpoint) return;
      const connection: Connection = {
        scope,
        workspace,
        name: identity.name,
        folder,
        host,
        node,
        profile: custom,
        endpoint,
      };
      await this.publish(connection, port);
      if (scope.signal.aborted) return;
      this.connecting = false;
      this.render();
      this.log(
        `Pi started in ${environmentLabel()} for ${identity.uri}: ${workspace.cwd}\nListener: ${LOOPBACK}:${host.port}; editor: ${endpoint.address} (${endpoint.method}); ${host.health.modelCount} model(s).`,
      );
      if (host.health.modelCount === 0) this.log("Pi has no models. Run Pi: Sign In to add a provider.");
      this.logStaleAgentsLink(connection);
    } catch (error) {
      if (!scope.signal.aborted) throw error;
    } finally {
      this.connecting = false;
      if (this.connection?.scope !== scope) await this.disconnect(scope);
    }
  }

  /** Updates this window's registration and connection together, even if shutdown races the save. */
  private publish(connection: Connection, listenerPort = this.saved.listenerPort) {
    const { scope, host, endpoint, workspace } = connection;
    return scope.run(async (signal) => {
      await assertWorkspaceFolder(connection.folder, workspace.cwd);
      signal.throwIfAborted();
      checkForwarding();
      const current = this.connection;
      const unchanged = current?.scope === scope && current.endpoint.address === endpoint.address;
      // Keep the previous registration until both the new one and its saved settings are ready.
      const next = unchanged
        ? undefined
        : vscode.chat.registerRemoteAgentHost({
            name: connection.name,
            address: endpoint.address,
            connectionToken: host.token,
          });
      try {
        const manual = endpoint.method === "manual";
        await this.save({
          listenerPort,
          active: true,
          folder: connection.folder.toString(),
          manualEditorPort: manual ? endpoint.port : undefined,
          manualListenerPort: manual ? host.port : undefined,
        });
        signal.throwIfAborted();
      } catch (error) {
        next?.dispose();
        throw error;
      }
      if (next) {
        const previous = scope.registration;
        scope.registration = next;
        previous?.dispose();
      }
      this.connection = connection;
    });
  }

  /** The port the person forwarded `port` to, if they did. */
  private manualForward(port: number) {
    return this.saved.manualListenerPort === port ? this.saved.manualEditorPort : undefined;
  }

  private hasStaleAgentsLink({ endpoint, host }: Connection) {
    const { agentsAddress, agentsToken } = this.saved;
    return Boolean(agentsAddress) && (agentsAddress !== endpoint.address || agentsToken !== sha256(host.token));
  }

  private logStaleAgentsLink(connection: Connection) {
    if (this.hasStaleAgentsLink(connection))
      this.log("Pi's address or token changed. Remove the old entry in Agents, then run Pi: Set Up Agents Window.");
  }

  private async confirmInstall(packages: boolean, reinstall: boolean, managed?: ManagedNode) {
    const action = reinstall ? "Reinstall" : "Install";
    const subject = packages ? "Pi" : "Node.js for Pi";
    const detail = [
      ...(packages ? [`${RUNTIME_LABEL}\nInstall in: ${this.runtime.directory}`] : []),
      ...(managed
        ? [
            `A private copy of Node.js ${MANAGED_NODE_VERSION} and npm will be downloaded from nodejs.org.\nInstall in: ${managed.directory}\nThis won't change the system install or PATH.`,
          ]
        : []),
      reinstall
        ? "Close or disconnect the other Pi windows before reinstalling."
        : "Other workspaces in this environment share this install.",
    ].join("\n\n");
    const answer = await vscode.window.showInformationMessage(
      `${action} ${subject} in ${vscode.env.remoteName ?? "this environment"}?`,
      { modal: true, detail },
      action,
    );
    return answer === action;
  }

  /** Returns the launched toolchain, or undefined if the person cancelled. */
  private install(planned: NodeTools | ManagedNode, packages: boolean, replace: boolean) {
    const title =
      planned instanceof ManagedNode
        ? packages
          ? "Installing Node.js and Pi…"
          : "Installing Node.js…"
        : "Installing Pi…";
    return vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title, cancellable: true },
      async (_progress, cancellation) => {
        const cancel = new AbortController();
        const subscription = cancellation.onCancellationRequested(() => cancel.abort());
        if (cancellation.isCancellationRequested) cancel.abort();
        const signal = AbortSignal.any([this.lifetime.signal, cancel.signal]);
        try {
          signal.throwIfAborted();
          return await this.runtime.withInstallation(signal, async (signal) => {
            const tools = planned instanceof ManagedNode ? await planned.install(signal) : planned;
            if (!packages || (!replace && (await this.runtime.installed()))) return tools;
            if (!replace) await assertRuntimeIdle(this.runtime);
            const stopPi = async () => {
              await this.disconnect();
              await assertRuntimeIdle(this.runtime);
            };
            await this.runtime.install(tools, signal, replace ? stopPi : undefined);
            return tools;
          });
        } catch (error) {
          if (!cancel.signal.aborted || this.lifetime.signal.aborted) throw error;
          return undefined;
        } finally {
          subscription.dispose();
        }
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
    else await this.connect("restart", { port });
  }

  /** A running host keeps going: only the address Chat uses changes. */
  private async changeForwarding() {
    const choice = await vscode.window.showQuickPick(
      [
        { label: "Automatic", description: "Recommended", forwarding: "automatic" as const },
        { label: "Manual", description: "Forward the port yourself and enter it", forwarding: "manual" as const },
      ],
      { title: "Port Forwarding" },
    );
    if (!choice) return;
    const connection = this.connection;
    if (!connection) return this.connect("restart", { forwarding: choice.forwarding });
    const { scope, host } = connection;
    try {
      const endpoint = await editorEndpoint(
        host.port,
        { forwarding: choice.forwarding, saved: this.manualForward(host.port), interactive: true },
        scope.signal,
      );
      if (!endpoint || connection !== this.connection) return;
      const next = { ...connection, endpoint };
      await this.publish(next);
      if (this.connection === next) this.logStaleAgentsLink(next);
    } catch (error) {
      if (!scope.signal.aborted) throw error;
    }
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
      `Node.js executable: ${connection.node}`,
      `Listener: ${LOOPBACK}:${connection.host.port}`,
      `Chat host: ${connection.name} at ${connection.endpoint.address} (${connection.endpoint.method}), in this window only.`,
    ];
    const summary = [
      `Environment: VS Code ${vscode.version}, ${environmentLabel()}, trusted: ${vscode.workspace.isTrusted}.`,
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
