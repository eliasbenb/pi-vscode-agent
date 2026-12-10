import { realpath } from "node:fs/promises";
import { posix } from "node:path";
import * as vscode from "vscode";
import { isRecord, parseLoopback, PiError, validPort } from "#/common";

export const AUTO_START_SETTING = "piAgent.autoStart";
export const autoStart = () => vscode.workspace.getConfiguration().get<boolean>(AUTO_START_SETTING) !== false;
export const environmentLabel = () => `${vscode.env.remoteName ?? "local"} (${process.platform}/${process.arch})`;

/** This workspace's Pi settings, kept in VS Code's storage for the workspace. */
export interface Preferences {
  /** Pi starts when the workspace opens. */
  active?: boolean;
  /** The folder new chats start in. */
  folder?: string;
  /** A listener port the person chose. */
  listenerPort?: number;
  /** The person forwarded `manualListenerPort` to `manualEditorPort` themselves. */
  manualEditorPort?: number;
  manualListenerPort?: number;
  /** The address and a hash of the token last copied for the Agents window. */
  agentsAddress?: string;
  agentsToken?: string;
}

export function readPreferences(value: unknown): Preferences {
  if (!isRecord(value)) return {};
  return {
    active: value.active === true,
    folder: typeof value.folder === "string" ? value.folder : undefined,
    listenerPort: validPort(value.listenerPort) ? value.listenerPort : undefined,
    manualListenerPort: validPort(value.manualListenerPort) ? value.manualListenerPort : undefined,
    manualEditorPort: validPort(value.manualEditorPort) ? value.manualEditorPort : undefined,
    agentsAddress: typeof value.agentsAddress === "string" ? parseLoopback(value.agentsAddress)?.address : undefined,
    agentsToken:
      typeof value.agentsToken === "string" && /^[a-f0-9]{64}$/.test(value.agentsToken) ? value.agentsToken : undefined,
  };
}

/**
 * The workspace Pi keeps chats for: the window's `.code-workspace` file, or else its single folder. A remote
 * extension host sees `file:` URIs on its own machine, where Pi keeps its own state, so a path in WSL and the
 * same path in a container are still different workspaces.
 */
export function workspaceIdentity() {
  const file = vscode.workspace.workspaceFile;
  if (file) {
    if (file.scheme === "untitled")
      throw new PiError("Save this workspace with File: Save Workspace As…, then set up Pi again.");
    return { uri: file.toString(), name: posix.basename(file.path, ".code-workspace") || "Workspace" };
  }
  const [folder, ...others] = vscode.workspace.workspaceFolders ?? [];
  if (!folder || others.length) throw new PiError("Open a folder or workspace before setting up Pi.");
  return { uri: folder.uri.toString(), name: folder.name };
}

export function hasFolder(folder: vscode.Uri) {
  const uri = folder.toString();
  return vscode.workspace.workspaceFolders?.some((current) => current.uri.toString() === uri) ?? false;
}

export async function assertWorkspaceFolder(folder: vscode.Uri, cwd: string) {
  checkTrust();
  if (!hasFolder(folder) || (await realpath(folder.fsPath).catch(() => undefined)) !== cwd)
    throw new PiError("Pi's folder changed. Run Pi: Restart Host to choose it again.");
}

export function checkTrust() {
  if (!vscode.workspace.isTrusted) throw new PiError("Trust the workspace before running Pi.");
}

export function checkEnvironment() {
  checkTrust();
  if (vscode.env.uiKind !== vscode.UIKind.Desktop)
    throw new PiError("Open this workspace in VS Code Desktop to use Pi.");
  if (vscode.env.remoteName && !["wsl", "dev-container", "ssh-remote"].includes(vscode.env.remoteName))
    throw new PiError("Pi supports local, WSL, Dev Container, and Remote SSH desktop workspaces.");
}

/** The folder new chats start in. With several, the person picks one, and Pi reuses the pick when it restarts. */
export async function selectFolder(saved: string | undefined, interactive: boolean) {
  const folders = vscode.workspace.workspaceFolders?.filter(({ uri }) => uri.scheme === "file") ?? [];
  if (!folders.length) throw new PiError("Open a project folder before setting up Pi.");
  const previous = folders.find(({ uri }) => uri.toString() === saved);
  if (folders.length === 1 && (interactive || !saved || previous)) return folders[0];
  if (!interactive) {
    if (!previous) throw new PiError("Pi's folder isn't open anymore. Run Pi: Restart Host to choose another one.");
    return previous;
  }
  const pick = await vscode.window.showQuickPick(
    folders.map((folder) => ({ label: folder.name, description: folder.uri.fsPath, folder })),
    { title: "Which folder should new Pi chats start in?" },
  );
  return pick?.folder;
}
