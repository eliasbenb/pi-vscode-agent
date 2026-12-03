import { createHash, randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import * as vscode from "vscode";
import { DEFAULT_PORT, LOOPBACK, PiError, PortInUse, validToken } from "#/common";
import { AGENTS_HOSTS_KEY } from "#/connection/agents-window";
import { directEndpoint, FORWARDING_SETTING, type EditorEndpoint } from "#/connection/forwarding";
import { ENABLED_KEY, HOSTS_KEY, matches, PI_HOST_NAME, SYNC_KEY, type Host } from "#/connection/registration";
import { HostLifecycle } from "#/host/lifecycle";
import { PI_AGENT_NAME } from "#/host/preload";
import { findNode, Runtime, selectAgentDirectory, type RunningHost } from "#/host/runtime";
import { AHP_VERSION, PI_VERSION } from "#/host/versions";
import { confirmSessionDeletion, setupAgentsWindow } from "#/vscode/connection-ui";
import { chooseLogin } from "#/vscode/login";
import {
  askForwardedPort,
  askPort,
  checkForwarding,
  ForwardingUnavailable,
  resolveEditorEndpoint,
} from "#/vscode/ports";
import {
  chatRegistration,
  checkChat,
  checkTrust,
  DISABLE_AI_KEY,
  hostListExcludedFromSync,
  userArray,
} from "#/vscode/settings";
import { hasFolder, readPreferences, selectFolder, type Preferences } from "#/vscode/workspace";

const GUIDE = "https://github.com/eliasbenb/pi-vscode-agent#get-started";
const PREFERENCES = "pi.connection";
const RUNTIME_LABEL = `pi-ahp ${AHP_VERSION} / Pi ${PI_VERSION}`;
const WATCHED_SETTINGS = [HOSTS_KEY, ENABLED_KEY, SYNC_KEY, FORWARDING_SETTING, DISABLE_AI_KEY];
type ForwardingPreference = "saved" | "automatic" | "manual";
type ConnectMode = "setup" | "restore" | "restart" | "update";

interface Connection {
  folder: vscode.WorkspaceFolder;
  scope: HostLifecycle;
  host: RunningHost;
  endpoint: EditorEndpoint;
  registration: Host;
}

function agentDirectory() {
  return selectAgentDirectory(vscode.workspace.getConfiguration().get<string>("piAgent.agentDirectory"));
}

class PiExtension {
  private readonly runtime: Runtime;
  private readonly registration: ReturnType<typeof chatRegistration>;
  private readonly tokenKey: string;
  private readonly stateDirectory: string;
  private readonly output = vscode.window.createOutputChannel("Pi Agent");
  private readonly lifetime = new AbortController();
  private queue = Promise.resolve();
  private scope?: HostLifecycle;
  private connection?: Connection;
  private saved: Preferences;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.runtime = new Runtime(context.globalStorageUri.fsPath);
    const workspace = vscode.workspace.workspaceFile ?? vscode.workspace.workspaceFolders?.[0]?.uri;
    const id = createHash("sha256")
      .update(workspace?.toString() ?? "empty-window")
      .digest("hex")
      .slice(0, 20);
    this.tokenKey = `token:${id}`;
    this.stateDirectory = join(context.storageUri?.fsPath ?? join(this.runtime.storage, id), "ahp");
    this.saved = readPreferences(context.workspaceState.get(PREFERENCES));
    this.registration = chatRegistration(context.secrets, `registration:${id}`, () => {
      this.lifetime.signal.throwIfAborted();
      if (!this.scope) throw new PiError("Pi is no longer running in this window.");
      this.scope.signal.throwIfAborted();
      checkForwarding();
    });
  }

  private get environmentLabel() {
    return `${vscode.env.remoteName ?? "local"} (${process.platform}/${process.arch})`;
  }
  private get listenerPort() {
    return this.saved.listenerPort ?? DEFAULT_PORT;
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
        if (WATCHED_SETTINGS.some((key) => event.affectsConfiguration(key)))
          this.onSettingsChange(event.affectsConfiguration(SYNC_KEY));
      }),
    );
    if (!vscode.workspace.workspaceFolders?.length || !vscode.workspace.isTrusted) return;
    if (this.saved.active) void this.enqueue(() => this.connect("restore"));
    else
      this.notice(
        vscode.window.showInformationMessage(
          "Set up Pi in native Chat (experimental VS Code integration)?",
          "Set up Pi",
        ),
        {
          "Set up Pi": () => vscode.commands.executeCommand("piAgent.setup"),
        },
      );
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
    const message =
      error instanceof PiError ? error.message : "This operation failed. Run Pi: Show Diagnostics for details.";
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

  private onWorkspaceChange() {
    const connection = this.connection;
    if (connection && !hasFolder(connection.folder)) {
      this.invalidate(
        connection.scope,
        new PiError("The selected Pi folder was removed. Restart Pi to select a different workspace folder."),
      );
    }
  }

  private onSettingsChange(syncChanged: boolean) {
    const connection = this.connection;
    if (!connection && (!syncChanged || !this.saved.agentsAddress)) return;
    try {
      if (syncChanged && this.saved.agentsAddress && !hostListExcludedFromSync(AGENTS_HOSTS_KEY)) {
        void vscode.window.showWarningMessage(
          "Settings Sync may now copy your Agents token. Exclude the Agents host list again or remove Pi from Agents.",
        );
      }
      if (connection) this.assertRegistration(connection.registration);
    } catch (error) {
      if (connection) this.invalidate(connection.scope, error);
      else this.report(error);
    }
  }

  private assertRegistration(host: Host) {
    checkChat();
    checkForwarding();
    if (!hostListExcludedFromSync(HOSTS_KEY))
      throw new PiError(
        "The Chat host Settings Sync exclusion was removed. Pi disconnected; run Pi: Restart Host to restore it.",
      );
    if (!userArray(HOSTS_KEY).some((entry) => matches(entry, host)))
      throw new PiError("The Pi entry in User Settings changed. Check it before restarting Pi.");
  }

  private invalidate(scope: HostLifecycle, error: unknown) {
    if (this.scope !== scope) return;
    this.report(error);
    void this.disconnect(scope).catch((error: unknown) => this.report(error));
  }

  private async getScope() {
    this.lifetime.signal.throwIfAborted();
    if (this.scope?.signal.aborted) await this.disconnect(this.scope);
    this.lifetime.signal.throwIfAborted();
    if (this.scope) return this.scope;
    const scope = new HostLifecycle(
      this.runtime,
      () => this.unregister(),
      (error) => this.invalidate(scope, error),
    );
    this.scope = scope; // Let deactivate find the scope while it waits for the lock.
    try {
      await scope.acquire();
    } catch (error) {
      await this.disconnect(scope);
      throw error;
    }
    return scope;
  }

  private async unregister() {
    if ((await this.registration.remove()) && !this.lifetime.signal.aborted) {
      void vscode.window.showWarningMessage(
        "An edited Pi entry was preserved. Review chat.workspaceRemoteAgentHosts in User Settings.",
      );
    }
  }

  private async disconnect(scope = this.scope, finalize?: () => Promise<void>) {
    if (!scope) return;
    if (this.connection?.scope === scope) this.connection = undefined;
    try {
      await scope.close(finalize);
    } finally {
      if (this.scope === scope) this.scope = undefined;
    }
  }

  private async consent() {
    if (this.saved.consent) return true;
    const choice = await vscode.window.showWarningMessage(
      "Allow Pi to register in experimental native Chat?",
      {
        modal: true,
        detail:
          "VS Code saves the token in plaintext User Settings. Pi excludes the Chat host list from Settings Sync, but the setting still affects other windows. VS Code may send GitHub credentials to listed hosts. Keep the port private. Chat approval prompts do not control Pi's tools.",
      },
      "Allow in User Settings",
    );
    if (!choice) return false;
    this.lifetime.signal.throwIfAborted();
    await this.save({ consent: true });
    return true;
  }

  private async connect(mode: ConnectMode, forwarding: ForwardingPreference = "saved", port = this.listenerPort) {
    checkChat();
    checkForwarding();
    if (mode === "setup" && this.connection) {
      this.assertRegistration(this.connection.registration);
      this.showReady(this.connection.host.health.modelCount);
      return;
    }
    const signal = this.lifetime.signal;
    const folder = await selectFolder(this.saved.folder, mode !== "restore");
    if (!folder) return;
    const profile = agentDirectory();
    const previous = port === this.listenerPort ? (this.saved.manualEditorPort ?? this.saved.editorPort) : undefined;
    let manual = forwarding === "saved" && port === this.listenerPort ? this.saved.manualEditorPort : undefined;
    if (forwarding === "manual") {
      manual = await askForwardedPort(port, previous, signal);
      if (!manual) return;
    }
    signal.throwIfAborted();
    await mkdir(this.runtime.storage, { recursive: true, mode: 0o700 });
    const node = await findNode(this.runtime.storage, signal);
    const install = !(await this.runtime.installed()) || mode === "update";
    if (
      install &&
      !(await vscode.window.showInformationMessage(
        `Install ${RUNTIME_LABEL} in ${this.environmentLabel}?`,
        {
          modal: true,
          detail: `Node: ${node.version} (${node.node})\nScope: ${this.runtime.directory}\nProject: ${folder.uri.fsPath}\n\nNo project or container configuration files will change.`,
        },
        "Install",
      ))
    )
      return;
    if (!(await this.consent())) return;
    signal.throwIfAborted();
    const scope = await this.getScope();
    let committed = false;
    try {
      // Another window could uninstall Pi while the prompt was open.
      const installed = await this.runtime.installed();
      if (!installed && !install)
        throw new PiError("The runtime was removed by another window. Run Pi: Set up Pi to reinstall it.");
      const checkWorkspace = () => {
        checkChat();
        checkForwarding();
        if (!hasFolder(folder))
          throw new PiError("The selected project folder is no longer open. Restart Pi to select another folder.");
      };
      const clearConnection = () => {
        checkWorkspace();
        if (this.connection?.scope === scope) this.connection = undefined;
      };
      checkWorkspace();
      if (!installed || mode === "update") {
        if (!(await this.install(node.node, scope, clearConnection))) return;
      } else {
        clearConnection();
        await scope.stopHost();
      }
      const token = await scope.run(async (signal) => {
        const existing = await this.context.secrets.get(this.tokenKey);
        signal.throwIfAborted();
        if (existing !== undefined) {
          if (!validToken(existing))
            throw new PiError("Pi's stored connection token is invalid. Remove Pi and set it up again.");
          return existing;
        }
        const generated = randomBytes(32).toString("base64url");
        await this.context.secrets.store(this.tokenKey, generated);
        return generated;
      });
      const host = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Starting Pi and checking AHP readiness" },
        () => {
          checkWorkspace();
          return scope.start({
            node: node.node,
            cli: this.runtime.hostCli,
            cwd: folder.uri.fsPath,
            stateDir: this.stateDirectory,
            agentDirectory: profile,
            port,
            token,
          });
        },
      );
      const resolved = await resolveEditorEndpoint(port, manual, scope.signal);
      if (!resolved && mode === "restore")
        throw new ForwardingUnavailable(
          `VS Code couldn't restore a private forward for port ${port}. Configure it or run Pi: Restart Host.`,
        );
      const fallback = resolved ? undefined : await askForwardedPort(port, previous, scope.signal);
      const endpoint = resolved ?? (fallback === undefined ? undefined : directEndpoint(fallback, "manual"));
      if (!endpoint) return;
      const registration = { name: PI_HOST_NAME, address: endpoint.address, connectionToken: token };
      await scope.run(async (signal) => {
        if (!hasFolder(folder))
          throw new PiError("The selected project folder was removed. Restart Pi before registering Pi.");
        checkForwarding();
        await this.registration.register(registration);
        signal.throwIfAborted();
        this.assertRegistration(registration);
        await this.save({
          active: true,
          folder: folder.uri.toString(),
          listenerPort: port,
          editorPort: undefined,
          manualEditorPort: endpoint.method === "manual" ? endpoint.port : undefined,
        });
      });
      scope.signal.throwIfAborted();
      if (!hasFolder(folder))
        throw new PiError("The selected project folder was removed. Restart Pi to select another folder.");
      this.assertRegistration(registration);
      this.connection = { scope, folder, host, endpoint, registration };
      committed = true;
      this.output.appendLine(
        `Pi ready in ${this.environmentLabel}: ${folder.uri.fsPath}\nListener: ${LOOPBACK}:${port}; editor: ${endpoint.address} (${endpoint.method}); ${host.health.modelCount} model(s).`,
      );
      if (this.saved.agentsAddress && this.saved.agentsAddress !== endpoint.address) {
        void vscode.window.showWarningMessage(
          "Pi's address changed. If you use Agents, remove the old host there and run Pi: Set up Agents Window again.",
        );
      }
      if (mode !== "restore" || host.health.modelCount === 0) this.showReady(host.health.modelCount);
    } finally {
      if (!committed && this.connection?.scope !== scope) await this.disconnect(scope);
    }
  }

  private install(node: string, scope: HostLifecycle, beforeReplace: () => void) {
    return vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Installing the pinned Pi runtime", cancellable: true },
      async (_progress, cancellation) => {
        const cancel = new AbortController();
        const subscription = cancellation.onCancellationRequested(() => cancel.abort());
        if (cancellation.isCancellationRequested) cancel.abort();
        try {
          await scope.install(node, cancel.signal, beforeReplace);
          return true;
        } catch (error) {
          if (!cancel.signal.aborted || scope.signal.aborted) throw error;
          return false;
        } finally {
          subscription.dispose();
        }
      },
    );
  }

  private showReady(modelCount: number) {
    const open = () => vscode.commands.executeCommand("workbench.action.chat.open");
    if (modelCount === 0) {
      this.notice(
        vscode.window.showWarningMessage(
          "Pi found no models. Sign in or set the provider's environment variables. Then run Pi: Restart Host.",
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
          `Pi registered. Select ${PI_AGENT_NAME} [${PI_HOST_NAME}] in Chat's agent/session picker.`,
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

  private connectionUI() {
    const current = this.connection;
    if (!current) throw new PiError("Connect the managed Pi host for this workspace first.");
    const { folder, host, scope, registration } = current;
    return {
      folder,
      registration,
      listener: {
        port: host.port,
        token: registration.connectionToken,
        directory: host.health.defaultDirectory,
        signal: scope.signal,
      },
      assertCurrent: () => {
        if (current !== this.connection || scope.signal.aborted || !hasFolder(folder))
          throw new PiError("The Pi host changed. Restart Pi and try again.");
        this.assertRegistration(registration);
      },
    };
  }

  private async agentsWindow() {
    checkChat();
    if (!this.connection) await this.connect("setup");
    if (this.connection)
      await setupAgentsWindow(this.connectionUI(), this.saved.agentsAddress, (address) =>
        this.save({ agentsAddress: address }),
      );
  }

  private async login() {
    checkTrust();
    const folder = this.connection?.folder ?? (await selectFolder(this.saved.folder, true));
    if (!folder) return;
    if (!(await this.runtime.installed())) throw new PiError("Run Pi: Set up Pi to install the login CLI first.");
    const signal = this.lifetime.signal;
    const { node } = await findNode(this.runtime.storage, signal);
    const profile = agentDirectory();
    const providers = await this.runtime.loginProviders(node, profile, signal).catch(() => []);
    signal.throwIfAborted();
    const login = await chooseLogin(providers);
    if (!login) return;
    signal.throwIfAborted();
    checkTrust();
    if (!hasFolder(folder)) throw new PiError("The project folder was closed. Open it again before signing in.");
    vscode.window
      .createTerminal({
        name: "Pi Login",
        cwd: folder.uri,
        shellPath: node,
        shellArgs: [this.runtime.piCli, ...login.args],
        env: { NODE_OPTIONS: null, NODE_PATH: null, PI_CODING_AGENT_DIR: profile ?? null },
      })
      .show();
    void vscode.window.showInformationMessage(
      login.manual
        ? "Run /login in the Pi terminal, then exit and run Pi: Restart Host."
        : "Finish signing in, then run Pi: Restart Host to refresh the model list.",
    );
  }

  private async changePort() {
    checkTrust();
    const port = await askPort(
      {
        title: "Pi listener port",
        value: String(this.listenerPort),
      },
      this.lifetime.signal,
    );
    if (port && port !== this.connection?.host.port) await this.connect("restart", "saved", port);
  }

  private async changeForwarding() {
    checkTrust();
    if (!vscode.env.remoteName) {
      void vscode.window.showInformationMessage("Pi connects directly in a local workspace. No forwarding is needed.");
      return;
    }
    const choice = await vscode.window.showQuickPick(
      [
        { label: "Automatic (recommended)", mode: "automatic" as const },
        { label: "Enter a forwarded port manually", mode: "manual" as const },
      ],
      { title: "Pi editor port forwarding" },
    );
    if (choice) await this.connect("restart", choice.mode);
  }

  private async diagnostics() {
    const current = this.connection;
    this.output.appendLine(
      [
        `Environment: VS Code ${vscode.version}, ${this.environmentLabel}, trusted: ${vscode.workspace.isTrusted}.`,
        `Managed runtime: ${(await this.runtime.installed()) ? RUNTIME_LABEL : "not installed"}. Storage: ${this.runtime.storage}`,
        current
          ? `Project: ${current.folder.uri.fsPath}\nListener: ${LOOPBACK}:${current.host.port}. Chat host: ${current.registration.address} (${current.endpoint.method}).`
          : "No active managed Chat registration.",
        this.saved.agentsAddress
          ? `Last address copied for Agents: ${this.saved.agentsAddress}. Verify the entry in the Agents window.`
          : "To use this host in Agents, run Pi: Set up Agents Window.",
        "Pi checks the workspace listener, not the forwarded port. If Pi is missing in Chat, check the Ports view and restart Pi. Run pwd in a read-only session before editing files.",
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
          "This removes the Chat entry unless you edited it. Remove any Agents entry in the Agents window. Your Pi login and sessions stay. Settings Sync exclusions are unchanged.",
      },
      "Disconnect",
      "Disconnect and Uninstall Runtime",
    );
    if (!choice) return;
    const scope = await this.getScope();
    await this.disconnect(scope, async () => {
      await this.save({ active: false, consent: false, editorPort: undefined, manualEditorPort: undefined });
      await rm(join(this.stateDirectory, "settings.json"), { force: true });
      await this.context.secrets.delete(this.tokenKey);
      if (choice === "Disconnect and Uninstall Runtime") await this.runtime.uninstall();
      this.output.appendLine("Pi disconnected.");
    });
  }

  async deactivate() {
    this.lifetime.abort();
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
