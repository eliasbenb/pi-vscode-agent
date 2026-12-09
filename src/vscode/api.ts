import * as vscode from "vscode";
import { PiError } from "#/common";
import { ENABLE_PROPOSED_API, PROPOSAL, withProposedApi } from "#/vscode/argv";
import { withDesktopDocument } from "#/vscode/desktop";

/**
 * Whether Pi can add its host to this window's Chat:
 * - `disabled`: VS Code has the API but argv.json doesn't list Pi.
 * - `unsupported`: VS Code doesn't have the API.
 */
export type ApiState = "enabled" | "disabled" | "unsupported";

/**
 * Asks the API rather than reading the extension's declared proposals, which VS Code also empties once a proposal
 * is finalized and every extension may use it.
 */
export function apiState(): ApiState {
  const chat = vscode.chat as Partial<typeof vscode.chat> | undefined;
  if (typeof chat?.registerRemoteAgentHost !== "function") return "unsupported";
  try {
    // VS Code checks the proposal before the host, and refuses an unnamed host before adding it.
    chat.registerRemoteAgentHost({ name: "", address: "" }).dispose();
  } catch (error) {
    if (error instanceof Error && /\bAPI proposal\b/i.test(error.message) && error.message.includes(PROPOSAL))
      return "disabled";
  }
  return "enabled";
}

/** Asks to list Pi in argv.json, and does. Returns whether it did, after which VS Code must restart. */
export async function offerToEnableApi(extensionId: string) {
  const enable = "Enable";
  const choice = await vscode.window.showInformationMessage(
    "Let Pi add itself to Chat?",
    {
      modal: true,
      detail: `Pi adds a Chat host to this workspace's window only, so each workspace lists only its own chats. It uses VS Code's proposed ${PROPOSAL} API for that, which VS Code allows only for extensions listed in its runtime arguments (argv.json).\n\nPi will add itself to "${ENABLE_PROPOSED_API}" there. Proposed APIs can change when VS Code updates.`,
    },
    enable,
  );
  if (choice !== enable) return false;
  await withDesktopDocument(
    "workbench.action.configureRuntimeArguments",
    (uri) => uri.path.endsWith("/argv.json") && !uri.query && !uri.fragment,
    "argv.json",
    async (document) => {
      if (document.isDirty)
        throw new PiError("argv.json has unsaved changes. Save or revert them, then run Pi: Set Up Chat again.");
      const before = document.getText();
      const after = withProposedApi(before, extensionId);
      if (after === undefined) return;
      const whole = new vscode.Range(document.positionAt(0), document.positionAt(before.length));
      const edit = new vscode.WorkspaceEdit();
      edit.replace(document.uri, whole, after);
      if (!(await vscode.workspace.applyEdit(edit)) || document.getText() !== after || !(await document.save()))
        throw new PiError(
          `Couldn't save argv.json. Add "${ENABLE_PROPOSED_API}": ["${extensionId}"] with Preferences: Configure Runtime Arguments.`,
        );
    },
  );
  return true;
}

export async function offerToQuit() {
  const quit = "Quit VS Code";
  const answer = await vscode.window.showInformationMessage(
    "Quit VS Code to finish enabling Pi.",
    {
      modal: true,
      detail:
        "VS Code reads argv.json only when it starts. Quit VS Code, then open it again: your windows come back, and Pi finishes setting up this workspace.",
    },
    quit,
  );
  if (answer === quit) await vscode.commands.executeCommand("workbench.action.quit");
}
