import * as vscode from "vscode";
import { type Listener } from "#/ahp/client";
import { deleteSession, listSessions, type SavedSession } from "#/ahp/sessions";

interface Host {
  name: string;
  listener: Listener;
  assertCurrent(): void;
}

async function pickSession(host: Host) {
  let cursor: string | undefined;
  do {
    const page = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Loading Pi sessions…" },
      () => listSessions(host.listener, cursor),
    );
    cursor = page.nextCursor;
    const choices: (vscode.QuickPickItem & { session?: SavedSession })[] = page.items.map((session) => {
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
      void vscode.window.showInformationMessage("No more Pi sessions in this workspace.");
      return;
    }
    host.assertCurrent();
    const choice = await vscode.window.showQuickPick(choices, {
      title: `Delete a Pi session from ${host.name}`,
      placeHolder: "Choose a session",
    });
    if (!choice) return;
    if (choice.session) return choice.session;
  } while (cursor);
}

export async function pickAndDeleteSession(host: Host) {
  const session = await pickSession(host);
  if (!session) return;
  const approved = await vscode.window.showWarningMessage(
    `Delete Pi session "${session.title}"?`,
    { modal: true, detail: "This deletes the conversation and stops it if it's running. It won't undo file edits." },
    "Delete Session",
  );
  if (!approved) return;
  host.assertCurrent();
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "Deleting Pi session…" },
    () => deleteSession(host.listener, session),
  );
  void vscode.window.showInformationMessage("Pi session deleted.");
}
