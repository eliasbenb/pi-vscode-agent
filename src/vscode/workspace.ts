import * as vscode from "vscode";
import { isRecord, parseLoopback, PiError, validPort } from "#/common";

export interface Preferences {
  folder?: string;
  listenerPort?: number;
  manualEditorPort?: number;
  editorPort?: number; // Older versions: prefill only, not a manual override.
  agentsAddress?: string;
  active?: boolean;
  consent?: boolean;
}

export function readPreferences(value: unknown): Preferences {
  if (!isRecord(value)) return {};
  return {
    folder: typeof value.folder === "string" ? value.folder : undefined,
    listenerPort: validPort(value.listenerPort) ? value.listenerPort : undefined,
    editorPort: validPort(value.editorPort) ? value.editorPort : undefined,
    manualEditorPort: validPort(value.manualEditorPort) ? value.manualEditorPort : undefined,
    agentsAddress: typeof value.agentsAddress === "string" ? parseLoopback(value.agentsAddress)?.address : undefined,
    active: value.active === true,
    consent: value.consent === true,
  };
}

export function hasFolder(folder: vscode.WorkspaceFolder) {
  return (
    vscode.workspace.workspaceFolders?.some((current) => current.uri.toString() === folder.uri.toString()) ?? false
  );
}

export async function selectFolder(saved: string | undefined, interactive: boolean) {
  if (!vscode.workspace.isTrusted) throw new PiError("Trust the workspace before running Pi.");
  if (vscode.env.uiKind !== vscode.UIKind.Desktop) throw new PiError("Pi requires the VS Code desktop editor.");
  if (vscode.env.remoteName && !["wsl", "dev-container", "ssh-remote"].includes(vscode.env.remoteName)) {
    throw new PiError("Pi supports local, WSL, Dev Container, and Remote SSH desktop workspaces.");
  }
  const folders =
    vscode.workspace.workspaceFolders?.filter(({ uri }) => ["file", "vscode-remote"].includes(uri.scheme)) ?? [];
  if (!folders.length) throw new PiError("Open a project folder before setting up Pi.");
  const previous = folders.find(({ uri }) => uri.toString() === saved);
  if (folders.length === 1 && (interactive || !saved || previous)) return folders[0];
  if (!interactive) {
    if (!previous)
      throw new PiError(
        "The previously selected Pi folder is no longer available. Restart Pi and select a workspace folder.",
      );
    return previous;
  }
  const pick = await vscode.window.showQuickPick(
    folders.map((folder) => ({ label: folder.name, description: folder.uri.fsPath, folder })),
    {
      title: "Select the project Pi will run in",
    },
  );
  return pick?.folder;
}
