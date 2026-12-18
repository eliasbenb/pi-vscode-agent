import * as vscode from "vscode";
import { type Listener } from "#/ahp/client";
import { deleteSession, listSessions, type SavedSession } from "#/ahp/sessions";
import { PiError } from "#/common";

interface Host {
  name: string;
  listener: Listener;
  assertCurrent(): void;
}

const DELETE_ALL = "Delete All Sessions";
type Choice = vscode.QuickPickItem & { target?: SavedSession | "all" };

function sessionChoice(session: SavedSession): Choice {
  const modified = Date.parse(session.modifiedAt ?? "");
  return {
    label: session.title,
    description: Number.isFinite(modified) ? new Date(modified).toLocaleString() : undefined,
    detail: `Session ID: ${session.resource.slice("ahp-session:/".length)}`,
    target: session,
  };
}

async function pickSessions(host: Host) {
  const loading = { location: vscode.ProgressLocation.Notification, title: "Loading Pi sessions\u2026" };
  const sessions = new Map<string, SavedSession>();
  const cursors = new Set<string>();
  let cursor: string | undefined;

  async function nextPage() {
    host.assertCurrent();
    const page = await listSessions(host.listener, cursor);
    cursor = page.nextCursor;
    if (cursor) {
      if (cursors.has(cursor)) throw new PiError("Pi repeated a page of sessions. Run Pi: Restart Host and try again.");
      cursors.add(cursor);
    }
    for (const session of page.items) sessions.set(session.resource, session);
    return page.items;
  }

  do {
    const items = await vscode.window.withProgress(loading, nextPage);
    if (!items.length) continue;
    const choices = items.map(sessionChoice);
    if (cursor) choices.push({ label: "Show older sessions\u2026" });
    choices.push(
      { label: "", kind: vscode.QuickPickItemKind.Separator },
      { label: DELETE_ALL, description: "This workspace only", target: "all" },
    );
    host.assertCurrent();
    const choice = await vscode.window.showQuickPick(choices, {
      title: `Delete Pi sessions from ${host.name}`,
      placeHolder: "Choose a session or delete all sessions",
    });
    if (!choice) return;
    if (!choice.target) continue;
    if (choice.target !== "all") return choice.target;
    if (cursor) {
      await vscode.window.withProgress(loading, async () => {
        while (cursor) await nextPage();
      });
    }
    return [...sessions.values()];
  } while (cursor);
  void vscode.window.showInformationMessage("No more Pi sessions in this workspace.");
}

export async function pickAndDeleteSession(host: Host) {
  const target = await pickSessions(host);
  if (!target) return;
  host.assertCurrent();
  const all = Array.isArray(target);
  const sessions = all ? target : [target];
  const count = sessions.length;
  const action = all ? DELETE_ALL : "Delete Session";
  const approved = await vscode.window.showWarningMessage(
    all ? `Delete all Pi sessions in "${host.name}"?` : `Delete Pi session "${target.title}"?`,
    {
      modal: true,
      detail: all
        ? `This deletes ${count} conversation${count === 1 ? "" : "s"} and stops any that are running.`
        : "This deletes the conversation and stops it if it's running.",
    },
    action,
  );
  if (approved !== action) return;

  const title = all ? "Deleting Pi sessions\u2026" : "Deleting Pi session\u2026";
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, async (progress) => {
    let deleted = 0;
    try {
      for (const session of sessions) {
        host.assertCurrent();
        await deleteSession(host.listener, session);
        deleted++;
        if (all) progress.report({ message: `${deleted} of ${count}`, increment: 100 / count });
      }
    } catch (cause) {
      if (!deleted) throw cause;
      const message = `Pi confirmed ${deleted} of ${count} deletions. Check the session list before trying again.`;
      throw new PiError(message, { cause });
    }
  });
  void vscode.window.showInformationMessage(count === 1 ? "Pi session deleted." : `${count} Pi sessions deleted.`);
}
