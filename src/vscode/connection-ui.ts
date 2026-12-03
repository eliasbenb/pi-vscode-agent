import * as vscode from "vscode";
import { deletePiSession, listPiSessionPage, type SavedPiSession } from "#/ahp/sessions";
import { PiError } from "#/common";

interface ConnectionUI {
  folder: vscode.WorkspaceFolder;
  listener: { port: number; token: string; directory: string; signal: AbortSignal };
  assertCurrent(): void;
}

export async function confirmSessionDeletion(connection: ConnectionUI) {
  const { listener, folder } = connection;
  const visited = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Loading Pi sessions for this project" },
      () => listPiSessionPage(listener, cursor),
    );
    cursor = page.nextCursor;
    if (cursor) {
      if (visited.has(cursor)) throw new PiError("Pi repeated a session list page. Restart Pi and try again.");
      visited.add(cursor);
    }
    const choices: (vscode.QuickPickItem & { session?: SavedPiSession })[] = page.items.map((session) => {
      const modified = Date.parse(session.modifiedAt ?? "");
      return {
        label: session.title,
        description: Number.isFinite(modified) ? new Date(modified).toLocaleString() : undefined,
        detail: `Session ID: ${session.resource.slice("ahp-session:/".length)}`,
        session,
      };
    });
    if (cursor) choices.push({ label: "Show older sessions…" });
    if (!choices.length) {
      void vscode.window.showInformationMessage("No more Pi sessions for this folder.");
      return;
    }
    connection.assertCurrent();
    const choice = await vscode.window.showQuickPick(choices, {
      title: `Delete a Pi session from ${folder.name}`,
      placeHolder: "Select a session to review before deleting",
    });
    if (!choice) return;
    const session = choice.session;
    if (!session) continue;
    const approved = await vscode.window.showWarningMessage(
      `Delete Pi session "${session.title}"?`,
      {
        modal: true,
        detail: `${choice.detail}\nProject: ${folder.uri.fsPath}\n\nThis deletes the session history from Pi and may be permanent. Any running turn in the session will stop.`,
      },
      "Delete Session",
    );
    if (!approved) return;
    connection.assertCurrent();
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Deleting the selected Pi session" },
      () => deletePiSession(listener, session),
    );
    void vscode.window.showInformationMessage("Pi session deleted.");
    return;
  } while (cursor);
}
