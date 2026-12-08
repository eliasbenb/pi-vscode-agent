import * as vscode from "vscode";
import { isRecord, parseLoopback, PiError, validPort } from "#/common";

export interface Preferences {
  folder?: string;
  project?: string;
  listenerPort?: number;
  manualEditorPort?: number;
  manualListenerPort?: number;
  agentsAddress?: string;
  agentsToken?: string;
  active?: boolean;
  consent?: boolean;
}

export function readPreferences(value: unknown): Preferences {
  if (!isRecord(value)) return {};
  return {
    folder: typeof value.folder === "string" ? value.folder : undefined,
    project: typeof value.project === "string" && /^[a-f0-9]{64}$/.test(value.project) ? value.project : undefined,
    listenerPort: validPort(value.listenerPort) ? value.listenerPort : undefined,
    manualListenerPort: validPort(value.manualListenerPort) ? value.manualListenerPort : undefined,
    manualEditorPort: validPort(value.manualEditorPort) ? value.manualEditorPort : undefined,
    agentsAddress: typeof value.agentsAddress === "string" ? parseLoopback(value.agentsAddress)?.address : undefined,
    agentsToken:
      typeof value.agentsToken === "string" && /^[a-f0-9]{64}$/.test(value.agentsToken) ? value.agentsToken : undefined,
    active: value.active === true,
    consent: value.consent === true,
  };
}

export function hasFolder(folder: vscode.WorkspaceFolder) {
  const uri = folder.uri.toString();
  return vscode.workspace.workspaceFolders?.some((current) => current.uri.toString() === uri) ?? false;
}

export function checkTrust() {
  if (!vscode.workspace.isTrusted) throw new PiError("Trust the workspace before running Pi.");
}

export async function selectFolder(saved: string | undefined, interactive: boolean) {
  checkTrust();
  if (vscode.env.uiKind !== vscode.UIKind.Desktop)
    throw new PiError("Open this workspace in VS Code Desktop to use Pi.");
  if (vscode.env.remoteName && !["wsl", "dev-container", "ssh-remote"].includes(vscode.env.remoteName)) {
    throw new PiError("Pi supports local, WSL, Dev Container, and Remote SSH desktop workspaces.");
  }
  const folders =
    vscode.workspace.workspaceFolders?.filter(({ uri }) => ["file", "vscode-remote"].includes(uri.scheme)) ?? [];
  if (!folders.length) throw new PiError("Open a project folder before setting up Pi.");
  const previous = folders.find(({ uri }) => uri.toString() === saved);
  if (folders.length === 1 && (interactive || !saved || previous)) return folders[0];
  if (!interactive) {
    if (!previous) throw new PiError("Pi's folder isn't open anymore. Run Pi: Restart Host to choose another one.");
    return previous;
  }
  const pick = await vscode.window.showQuickPick(
    folders.map((folder) => ({ label: folder.name, description: folder.uri.fsPath, folder })),
    {
      title: "Which folder should Pi use?",
    },
  );
  return pick?.folder;
}
