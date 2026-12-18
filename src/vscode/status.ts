import * as vscode from "vscode";
import { commandId } from "#/commands";
import { type ApiState } from "#/vscode/api";
import { PROPOSAL } from "#/vscode/argv";
import { AUTO_START_SETTING, environmentLabel } from "#/vscode/workspace";

interface RunningStatus {
  name: string;
  cwd: string;
  models: number;
  customProfile?: string;
  profileDirectory: string;
  listener: string;
  endpoint: string;
  /** pi-ahp's and Pi's versions. */
  runtime: string;
  piCli: string;
  staleAgentsLink: boolean;
  /** Why the managed profile's last sync failed, while it keeps failing. */
  syncProblem?: string;
}

export interface WindowState {
  trusted: boolean;
  hasFolders: boolean;
  enabled: boolean;
  api: ApiState;
  restartPending: boolean;
  starting: boolean;
  autoStart: boolean;
  problem?: string;
  host?: RunningStatus;
}

interface StatusSummary {
  label: string;
  detail: string;
  warning?: boolean;
  badge?: string;
  action?: "openChat" | "setUp" | "openTerminal" | "restartHost";
}

/** Shared by the status bar and dashboard. */
export function describeStatus(state: WindowState): StatusSummary {
  if (state.host?.syncProblem)
    return {
      label: "Not syncing",
      detail: `Pi is running, but its profile can't sync with your desktop. ${state.host.syncProblem}`,
      warning: true,
      badge: "warning",
    };
  if (state.host)
    return state.host.models
      ? {
          label: "Running",
          detail: `Pi is running. Select Pi [${state.host.name}] in the agent picker.`,
          action: "openChat",
        }
      : {
          label: "Sign-in needed",
          detail: "Pi has no models. Run /login in a Pi terminal to add a provider.",
          warning: true,
          badge: "warning",
          action: "openTerminal",
        };
  if (state.starting) return { label: "Starting", detail: "Pi is starting.", badge: "sync~spin" };
  if (state.restartPending)
    return {
      label: "Restart required",
      detail: "Quit and reopen VS Code to finish enabling Pi.",
      warning: true,
      badge: "debug-restart",
      action: "setUp",
    };
  if (state.api === "unsupported")
    return {
      label: "API unavailable",
      detail: "This version of VS Code can't add Pi to Chat.",
      warning: true,
      badge: "warning",
    };
  if (!state.trusted) return { label: "Not trusted", detail: "Trust the workspace before running Pi." };
  if (!state.hasFolders) return { label: "No folder", detail: "Open a project folder to set up Pi." };
  if (state.api === "disabled" && state.enabled)
    return {
      label: "API not enabled",
      detail: `Pi can't join Chat until VS Code enables its ${PROPOSAL} API for Pi.`,
      warning: true,
      badge: "warning",
      action: "setUp",
    };
  if (!state.enabled) return { label: "Not set up", detail: "Set up Pi in this workspace.", action: "setUp" };
  if (state.problem)
    return {
      label: "Needs attention",
      detail: state.problem,
      warning: true,
      badge: "debug-disconnect",
      action: "restartHost",
    };
  if (!state.autoStart)
    return {
      label: "Stopped",
      detail: `Pi doesn't start by itself because ${AUTO_START_SETTING} is off.`,
      badge: "debug-start",
      action: "restartHost",
    };
  return {
    label: "Stopped",
    detail: "Pi isn't running in this window.",
    warning: true,
    badge: "debug-disconnect",
    action: "restartHost",
  };
}

export const STALE_AGENTS_LINK =
  "The saved Agents link is out of date. Remove the old entry, then run Pi: Set Up Agents Window.";

export function hostDetails(host: RunningStatus): [string, string][] {
  return [
    ["Workspace", host.name],
    ["Models", String(host.models)],
    ["Profile in use", host.customProfile ? "Custom profile" : "Managed profile"],
    ["Listener", host.listener],
    ["Chat endpoint", host.endpoint],
    ["Runtime", host.runtime],
    ["Folder", host.cwd],
    ["Pi executable", host.piCli],
    ["Profile directory", host.profileDirectory],
  ];
}

/** Shows what's happening without opening a notification on startup. */
export class PiStatus implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  private readonly contexts = new Map<string, boolean>();

  dispose() {
    this.item.dispose();
  }

  render(state: WindowState) {
    const { host } = state;
    this.setContext("piAgent.connected", Boolean(host));
    this.setContext("piAgent.enabled", state.enabled || Boolean(host));
    const summary = describeStatus(state);
    this.item.name = "Pi";
    this.item.text = summary.badge ? `$(pi-logo) $(${summary.badge})` : "$(pi-logo)";
    this.item.tooltip = [
      summary.detail,
      ...(host ? [`Models: ${host.models} · ${environmentLabel()}`] : []),
      ...(host?.staleAgentsLink ? [STALE_AGENTS_LINK] : []),
      "Click to open the Pi dashboard.",
    ].join("\n\n");
    this.item.accessibilityInformation = { label: `Pi: ${summary.label}. Open Pi dashboard.` };
    this.item.command = commandId("openDashboard");
    this.item.backgroundColor = summary.warning ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
    this.item.show();
  }

  private setContext(key: string, value: boolean) {
    if (this.contexts.get(key) === value) return;
    this.contexts.set(key, value);
    void vscode.commands.executeCommand("setContext", key, value);
  }
}
