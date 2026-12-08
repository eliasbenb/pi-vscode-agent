import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import * as vscode from "vscode";
import { isRecord, LOOPBACK, PiError, PortInUse } from "#/common";
import { AGENTS_HOSTS_KEY } from "#/connection/agents-window";
import { FORWARDING_SETTING, type EditorEndpoint } from "#/connection/forwarding";
import { type Host } from "#/connection/registration";
import { fingerprint } from "#/connection/registration-plan";
import { FailureStreak } from "#/host/lease-policy";
import { HostLifecycle } from "#/host/lifecycle";
import { assertRuntimeIdle, Project, type HostLease } from "#/host/project";
import { findNode, PROFILE_FILES, Runtime, selectAgentDirectory, writeManagedProfile } from "#/host/runtime";
import { AHP_VERSION, PI_VERSION } from "#/host/versions";
import { confirmSessionDeletion, setupAgentsWindow } from "#/vscode/connection-ui";
import { child, ifPresent } from "#/vscode/desktop-lock";
import { chooseLogin } from "#/vscode/login";
import { ManagedProfile } from "#/vscode/managed-profile";
import {
  askForwardedPort,
  askPort,
  checkForwarding,
  editorEndpoint,
  ForwardingUnavailable,
  type ForwardingPreference,
} from "#/vscode/ports";
import { checkChat, DesktopSettings } from "#/vscode/settings";
import { checkTrust, hasFolder, readPreferences, selectFolder, type Preferences } from "#/vscode/workspace";

const GUIDE = "https://github.com/eliasbenb/pi-vscode-agent#get-started";
const PREFERENCES = "pi.connection";
const PROFILE_SETTING = "piAgent.agentDirectory";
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

function agentDirectory() {
  return selectAgentDirectory(vscode.workspace.getConfiguration().get<string>(PROFILE_SETTING));
}

class PiExtension {
  private readonly runtime: Runtime;
  private readonly output = vscode.window.createOutputChannel("Pi Agent");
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
  }

  activate() {
    const command = (id: string, run: () => Promise<void>) =>
      vscode.commands.registerCommand(`piAgent.${id}`, () => this.enqueue(run));
    this.context.subscriptions.push(
      this.output,
      command("setup", () => this.connect("setup")),
      command("login", () => this.login()),
      command("signOut", () => this.signOut()),
      command("openProfile", () => this.openProfile()),
      command("restartHost", () => this.connect("restart")),
      command("update", () => this.connect("update")),
      command("listenerPort", () => this.changePort()),
      command("forwarding", () => this.changeForwarding()),
      command("agentsWindow", () => this.agentsWindow()),
      command("deleteSession", () => confirmSessionDeletion(this.connectionUI())),
      command("diagnostics", () => this.diagnostics()),
      command("remove", () => this.remove()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.onWorkspaceChange()),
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
      }),
    );
    if (!vscode.workspace.workspaceFolders?.length || !vscode.workspace.isTrusted) return;
    if (this.saved.active) void this.enqueue(() => this.connect("restore"));
    else {
      // A profile that already consented can clean up entries from a crashed project
      // without starting Pi or asking an unrelated project to install it.
      void DesktopSettings.open(this.context.globalState, false)
        .then((settings) => settings.remove())
        .catch(() => {});
      this.notice(vscode.window.showInformationMessage("Use Pi in Chat?", "Set up Pi"), {
        "Set up Pi": () => vscode.commands.executeCommand("piAgent.setup"),
      });
    }
  }

  private enqueue(run: () => Promise<void>) {
    this.queue = this.queue
      .then(async () => {
        if (!this.lifetime.signal.aborted) await run();
      })
      .catch((error: unknown) => this.report(error));
    return this.queue;
  }

  private notice<T>(notice: Thenable<T>, actions: Record<string, () => unknown> = {}) {
    void Promise.resolve(notice)
      .then(async (choice) => {
        if (typeof choice === "string" && !this.lifetime.signal.aborted) await actions[choice]?.();
      })
      .catch(() => {});
  }

  private report(error: unknown) {
    if (this.lifetime.signal.aborted) return;
    const message = error instanceof PiError ? error.message : "Something went wrong. Try Pi: Show Diagnostics.";
    this.output.appendLine(message);
    this.notice(
      vscode.window.showErrorMessage(
        `Pi: ${message}`,
        ...(error instanceof PortInUse
          ? ["Change Listener Port"]
          : error instanceof ForwardingUnavailable
            ? ["Configure Port Forwarding"]
            : []),
        "Setup Guide",
        "Diagnostics",
      ),
      {
        "Change Listener Port": () => vscode.commands.executeCommand("piAgent.listenerPort"),
        "Configure Port Forwarding": () => vscode.commands.executeCommand("piAgent.forwarding"),
        "Setup Guide": () => vscode.env.openExternal(vscode.Uri.parse(GUIDE)),
        Diagnostics: () => vscode.commands.executeCommand("piAgent.diagnostics"),
      },
    );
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
    this.notice(
      vscode.window.showInformationMessage(
        "Pi is still using its previous profile. Restart the host to use the new Pi Agent Directory.",
        "Restart Host",
      ),
      { "Restart Host": () => vscode.commands.executeCommand("piAgent.restartHost") },
    );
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
      throw new PiError("This folder now points somewhere else. Run Pi: Set up Pi to choose it again.");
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
        const registration = await settings.register(
          {
            name: basename(project.cwd).trim() || folder.name || "Project",
            address: endpoint.address,
            connectionToken: host.token,
          },
          signal,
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
      monitor = this.watchConnection(ready, checkWorkspace);
      this.output.appendLine(
        `Pi ${host.reused ? "reused" : "started"} in ${this.environmentLabel}: ${project.cwd}\nListener: ${LOOPBACK}:${host.port}; editor: ${endpoint.address} (${endpoint.method}); ${host.health.modelCount} model(s).`,
      );
      if (host.reused && mode === "restart")
        void vscode.window.showInformationMessage("Another window is using this host, so Pi left it running.");
      if (
        this.saved.agentsAddress &&
        (this.saved.agentsAddress !== endpoint.address || this.saved.agentsToken !== fingerprint(host.token))
      )
        void vscode.window.showWarningMessage(
          "Pi's address or token changed. Remove the old entry in Agents and run Pi: Set up Agents Window again.",
        );
      if (mode !== "restore" || host.health.modelCount === 0) this.showReady(ready);
    } finally {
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
            void vscode.window.showWarningMessage(
              "Settings Sync may copy your Agents token. Run Pi: Set up Agents Window or remove the entry in Agents.",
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
      this.notice(
        vscode.window.showWarningMessage(
          "No models are available. Sign in to Pi, then run Pi: Restart Host.",
          "Sign in to Pi",
          "Open Chat",
        ),
        {
          "Sign in to Pi": () => vscode.commands.executeCommand("piAgent.login"),
          "Open Chat": open,
        },
      );
    } else {
      this.notice(
        vscode.window.showInformationMessage(
          `Select Pi [${connection.registration.name}] in the Chat agent picker to work in ${connection.project.cwd}.`,
          "Open Chat",
          "Set up Agents Window",
        ),
        {
          "Open Chat": open,
          "Set up Agents Window": () => vscode.commands.executeCommand("piAgent.agentsWindow"),
        },
      );
    }
  }

  private async assertProjectFolder(folder: vscode.WorkspaceFolder, project: Project) {
    if (!hasFolder(folder) || (await realpath(folder.uri.fsPath).catch(() => undefined)) !== project.cwd)
      throw new PiError("Pi's folder changed. Run Pi: Restart Host to pick it again.");
  }

  private connectionUI() {
    const current = this.connection;
    if (!current) throw new PiError("Run Pi: Set up Pi in this window first.");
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
          throw new PiError("The Pi host changed. Restart Pi and try again.");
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

  private async login() {
    checkTrust();
    const folder = this.connection?.folder ?? (await selectFolder(this.saved.folder, true));
    if (!folder) return;
    if (!(await this.runtime.installed())) throw new PiError("Run Pi: Set up Pi to install the login CLI first.");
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
      const finish = managed ? "then exit Pi or close the terminal" : "then run Pi: Restart Host";
      void vscode.window.showInformationMessage(
        login.manual ? `Run /login in the Pi terminal, ${finish}.` : `Finish signing in, ${finish}.`,
      );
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
      this.notice(
        vscode.window.showInformationMessage(
          "Pi saved your sign-in for every workspace. Restart the host to refresh the model list.",
          "Restart Host",
        ),
        { "Restart Host": () => vscode.commands.executeCommand("piAgent.restartHost") },
      );
    } finally {
      await this.discardLogin(directory);
    }
  }

  private async signOut() {
    checkTrust();
    if (agentDirectory()) throw new PiError("Pi uses the profile in piAgent.agentDirectory. Sign out with Pi there.");
    const managed = await this.managedProfile();
    const providers = await managed.providers(this.lifetime.signal);
    if (!providers.length) {
      void vscode.window.showInformationMessage("Pi isn't signed in to any provider.");
      return;
    }
    const provider = await vscode.window.showQuickPick(providers, { title: "Sign out of a provider" });
    if (!provider) return;
    await managed.update(
      (auth) => Object.fromEntries(Object.entries(auth).filter(([id]) => id !== provider)),
      this.lifetime.signal,
    );
    this.notice(
      vscode.window.showInformationMessage(
        `Pi signed out of ${provider}. Restart the host to apply it.`,
        "Restart Host",
      ),
      { "Restart Host": () => vscode.commands.executeCommand("piAgent.restartHost") },
    );
  }

  private async openProfile() {
    checkTrust();
    const profile = agentDirectory();
    if (profile) {
      void vscode.window.showInformationMessage(`Pi uses the profile at ${profile}. Edit its files there.`);
      return;
    }
    const managed = await this.managedProfile();
    const name = await vscode.window.showQuickPick([...PROFILE_FILES], { title: "Open a Pi profile file" });
    if (!name) return;
    const uri = child(managed.folder, name);
    if (!(await ifPresent(vscode.workspace.fs.stat(uri)))) {
      await vscode.workspace.fs.createDirectory(managed.folder);
      await vscode.workspace.fs.writeFile(uri, Buffer.from("{}\n", "utf8"));
    }
    await vscode.window.showTextDocument(uri);
    void vscode.window.showInformationMessage("Every workspace uses this file. Run Pi: Restart Host after saving.");
  }

  private async changePort() {
    checkTrust();
    const port = await askPort(
      {
        title: "Pi listener port",
        value: (this.connection?.host.port ?? this.saved.listenerPort)?.toString(),
        prompt: "Enter a port only if you need a fixed one.",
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
    checkTrust();
    if (!vscode.env.remoteName) {
      void vscode.window.showInformationMessage("This workspace is local. Pi doesn't need port forwarding.");
      return;
    }
    const choice = await vscode.window.showQuickPick(
      [
        { label: "Automatic (recommended)", mode: "automatic" as const },
        { label: "Enter a port yourself", mode: "manual" as const },
      ],
      { title: "Port forwarding for Pi" },
    );
    if (choice) await this.connect("restart", choice.mode);
  }

  private async diagnostics() {
    const current = this.connection;
    this.output.appendLine(
      [
        `Environment: VS Code ${vscode.version}, ${this.environmentLabel}, trusted: ${vscode.workspace.isTrusted}.`,
        `Managed runtime: ${(await this.runtime.installed()) ? RUNTIME_LABEL : "not installed"}. Storage: ${this.runtime.storage}`,
        `Pi profile: ${agentDirectory() ?? `managed (${this.runtime.managedProfile}; credentials in VS Code's secret storage)`}`,
        current
          ? `Project: ${current.folder.uri.fsPath}\nChat history: ${current.project.history}\nListener: ${LOOPBACK}:${current.host.port}. Chat host: ${current.registration.name} at ${current.registration.address} (${current.endpoint.method}).`
          : "No active managed Chat registration.",
        this.saved.agentsAddress
          ? `Last address copied for Agents: ${this.saved.agentsAddress}. Verify the entry in the Agents window.`
          : "To use this host in Agents, run Pi: Set up Agents Window.",
        "The agent picker selects the host's project when no folder is sent. The host rejects a conflicting folder. Pi checks the workspace listener, not the forwarded port.",
      ].join("\n"),
    );
    this.output.show(true);
  }

  private async remove() {
    checkTrust();
    const choice = await vscode.window.showWarningMessage(
      "Remove Pi from this workspace?",
      {
        modal: true,
        detail:
          "Your login and sessions stay. Other windows can keep using Pi. When the last window disconnects, Pi removes its Chat entry unless you edited it. Remove any Agents entry yourself.",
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
    this.output.appendLine("Pi disconnected in this window.");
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
