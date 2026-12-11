import * as vscode from "vscode";
import { commandId } from "#/commands";
import { isRecord, PiError } from "#/common";
import { parseProfileDirectory } from "#/host/profile";
import { actionLabel, dashboardHtml, type DashboardAction } from "#/vscode/dashboard-view";
import { configuredProfile, pickHostProfileFolder, PROFILE_SETTING, type ProfileCommands } from "#/vscode/profile";
import { describeStatus, hostDetails, STALE_AGENTS_LINK, type WindowState } from "#/vscode/status";
import { AUTO_START_SETTING, checkTrust, environmentLabel } from "#/vscode/workspace";

type Feedback = { scope: "action" | "autoStart" | "profile"; text: string; error?: boolean };
const PROFILE_ACTIONS = ["chooseProfileFolder", "revealManagedProfile", "importProfile", "openHostProfile"] as const;

/** One editor tab per window. Reuse the existing commands for operations on Pi. */
export class PiDashboard implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private busy = false;
  private profileFocus = 0;
  private feedback?: Feedback;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly windowState: () => WindowState,
    private readonly profiles: Pick<ProfileCommands, "revealManagedProfile" | "openHostProfile">,
  ) {}

  get visible() {
    return this.panel?.visible ?? false;
  }

  open() {
    if (this.panel) return this.panel.reveal();
    const assets = vscode.Uri.joinPath(this.extensionUri, "assets");
    const panel = vscode.window.createWebviewPanel("pi-dashboard", "Pi Dashboard", vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: [assets],
    });
    this.panel = panel;
    panel.iconPath = vscode.Uri.joinPath(assets, "icon.png");
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.profileFocus = 0;
      this.feedback = undefined;
    });
    panel.onDidChangeViewState(() => this.render());
    panel.webview.onDidReceiveMessage((message: unknown) => void this.receive(panel, message));
    panel.webview.html = dashboardHtml(panel.webview, assets);
  }

  openProfile() {
    checkTrust();
    this.profileFocus++;
    this.open();
    this.render();
  }

  render() {
    if (!this.panel?.visible) return;
    void Promise.resolve(this.panel.webview.postMessage(this.snapshot())).catch(() => {});
  }

  dispose() {
    this.panel?.dispose();
  }

  private snapshot() {
    const state = this.windowState();
    const { host } = state;
    const trusted = vscode.workspace.isTrusted;
    const hasFolders = Boolean(vscode.workspace.workspaceFolders?.length);
    const config = vscode.workspace.getConfiguration();
    const autoStart = config.inspect<boolean>(AUTO_START_SETTING);
    const profile = configuredProfile(config);
    const custom = profile || undefined;
    const summary = describeStatus(state);
    const actions: DashboardAction[] = ["showDiagnostics", "openSettings"];
    if (trusted) {
      actions.push("signOut", ...PROFILE_ACTIONS);
      if (hasFolders) {
        actions.push("configurePorts", "signIn");
        if (state.api !== "unsupported") {
          actions.push("setUp", "setUpAgents", "reinstallRuntime");
          if (state.enabled || host) actions.push("restartHost");
        }
      }
      if (host) actions.push("openChat", "deleteSession");
      if (state.enabled || host) actions.push("disconnect");
    }
    const primary = summary.action && actions.includes(summary.action) ? summary.action : undefined;
    return {
      type: "state",
      environment: environmentLabel(),
      label: summary.label,
      warning: summary.warning ?? false,
      detail: !trusted
        ? "Trust the workspace before running Pi."
        : !hasFolders && !host
          ? "Open a project folder to set up Pi."
          : summary.detail,
      details: host ? hostDetails(host) : [],
      agentsWarning: host?.staleAgentsLink ? STALE_AGENTS_LINK : undefined,
      primary: primary && { action: primary, label: primary === "restartHost" ? "Start Host" : actionLabel(primary) },
      actions,
      canEditAutoStart: trusted && (hasFolders || Boolean(vscode.workspace.workspaceFile)),
      autoStart: autoStart?.workspaceValue === true ? "on" : autoStart?.workspaceValue === false ? "off" : "inherit",
      inheritedAutoStart: (autoStart?.globalValue ?? autoStart?.defaultValue) !== false,
      canEditProfile: trusted,
      profileFocus: this.profileFocus,
      hostProfile: host ? host.profile : custom,
      profile,
      profilePending: Boolean(host && host.profile !== custom),
      busy: this.busy,
      feedback: this.feedback,
    };
  }

  private async receive(panel: vscode.WebviewPanel, message: unknown) {
    if (panel !== this.panel || !isRecord(message)) return;
    const { type } = message;
    if (type === "ready" || this.busy) return this.render();
    if (type !== "action" && type !== "autoStart" && type !== "profile") return;
    this.busy = true;
    this.feedback = undefined;
    try {
      const state = this.snapshot();
      const config = vscode.workspace.getConfiguration();
      if (type === "autoStart" && state.canEditAutoStart) {
        const { value } = message;
        if (value !== "inherit" && value !== "on" && value !== "off") throw new PiError("Choose an auto-start option.");
        await config.update(
          AUTO_START_SETTING,
          value === "inherit" ? undefined : value === "on",
          vscode.ConfigurationTarget.Workspace,
        );
        this.feedback = { scope: type, text: "Workspace auto-start saved." };
      } else if (type === "profile" && state.canEditProfile) {
        if (typeof message.value !== "string") throw new PiError("Enter a profile directory.");
        await config.update(
          PROFILE_SETTING,
          parseProfileDirectory(message.value) ?? "",
          vscode.ConfigurationTarget.Global,
        );
        this.feedback = { scope: type, text: "Profile directory saved." };
      } else if (type === "action") {
        const action = state.actions.find((action) => action === message.action);
        if (!action) throw new PiError("That action isn't available in this window right now.");
        await this.runAction(action, panel, state);
      } else throw new PiError("That setting can't be changed in this window right now.");
    } catch (error) {
      this.feedback = {
        scope: type === "action" && PROFILE_ACTIONS.some((action) => action === message.action) ? "profile" : type,
        text:
          error instanceof PiError
            ? error.message
            : `Couldn't ${type === "action" ? "open that command" : "save the setting"}. Try again from VS Code.`,
        error: true,
      };
    } finally {
      this.busy = false;
      this.render();
    }
  }

  private async runAction(
    action: DashboardAction,
    panel: vscode.WebviewPanel,
    state: ReturnType<PiDashboard["snapshot"]>,
  ) {
    switch (action) {
      case "openChat":
        return vscode.commands.executeCommand("workbench.action.chat.open");
      case "openSettings":
        return vscode.commands.executeCommand("workbench.action.openSettings", "@ext:eliasbenb.pi-vscode-agent");
      case "revealManagedProfile":
        return this.profiles.revealManagedProfile();
      case "openHostProfile":
        return this.profiles.openHostProfile(state.hostProfile);
      case "chooseProfileFolder": {
        const folder = await pickHostProfileFolder(
          "Choose Profile Folder on This Host",
          "Choose Folder",
          state.profile,
        );
        if (folder && panel === this.panel)
          await panel.webview.postMessage({ type: "profilePath", path: folder.fsPath });
        return;
      }
      default:
        return vscode.commands.executeCommand(commandId(action));
    }
  }
}
