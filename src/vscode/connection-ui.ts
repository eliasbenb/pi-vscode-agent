import * as vscode from "vscode";
import { probe, type ProjectListener } from "#/ahp/client";
import { deletePiSession, listPiSessionPage, type SavedPiSession } from "#/ahp/sessions";
import { PiError } from "#/common";
import { agentsConnectionUrl, AGENTS_HOSTS_KEY } from "#/connection/agents-window";
import { type Host } from "#/connection/registration";
import { type DesktopSettings } from "#/vscode/settings";

const OPEN_AGENTS = "workbench.action.openAgentsWindow";

interface ConnectionUI {
  folder: vscode.WorkspaceFolder;
  registration: Host;
  listener: ProjectListener;
  settings: DesktopSettings;
  assertCurrent(): Promise<void>;
}

export async function setupAgentsWindow(
  connection: ConnectionUI,
  previous: string | undefined,
  saveAddress: (address: string, token: string) => Promise<void>,
) {
  const { registration, listener } = connection;
  const choice = await vscode.window.showInformationMessage(
    `Use ${registration.name} in Agents?`,
    {
      modal: true,
      detail: [
        ...(previous && previous !== registration.address
          ? [`Remove the old entry (${previous}) in Agents first.`]
          : []),
        `In Agents, run Agents: Add Remote Agent Host…, paste the URL, and name it ${registration.name}. Keep this project window open.`,
        "The URL contains a token. Paste it only in Agents, then clear your clipboard. VS Code saves the token in User Settings; Pi keeps the list out of Settings Sync.",
      ].join("\n\n"),
    },
    "Copy URL and Open Agents",
  );
  if (!choice) return;
  await connection.assertCurrent();
  const url = agentsConnectionUrl(registration);
  await connection.settings.excludeFromSync(AGENTS_HOSTS_KEY, listener.signal);
  await probe(listener.port, listener.token, listener.signal);
  await saveAddress(registration.address, registration.connectionToken);
  await connection.assertCurrent();
  if (!(await connection.settings.isExcluded(AGENTS_HOSTS_KEY)))
    throw new PiError("The Agents host list's Settings Sync exclusion changed. No connection token was copied.");
  await vscode.env.clipboard.writeText(url);
  void Promise.resolve(
    vscode.window.showInformationMessage("URL copied. Paste it in Agents: Add Remote Agent Host…", "Clear Clipboard"),
  )
    .then(async (action) => {
      if (action === "Clear Clipboard" && (await vscode.env.clipboard.readText()) === url)
        await vscode.env.clipboard.writeText("");
    })
    .catch(() => {});
  try {
    await vscode.commands.executeCommand(OPEN_AGENTS);
  } catch {
    void vscode.window.showInformationMessage(
      "Couldn't open Agents. Open it from the title bar and add the host there.",
    );
  }
}

/** Lists this workspace's saved sessions, a page at a time, until the person picks one or gives up. */
async function pickSession(connection: ConnectionUI, title: string, empty: string) {
  const { listener } = connection;
  const visited = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Loading Pi sessions…" },
      () => listPiSessionPage(listener, cursor),
    );
    cursor = page.nextCursor;
    if (cursor) {
      if (visited.has(cursor)) throw new PiError("Pi returned the same sessions twice. Try Pi: Restart Host.");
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
      void vscode.window.showInformationMessage(empty);
      return;
    }
    await connection.assertCurrent();
    const choice = await vscode.window.showQuickPick(choices, { title, placeHolder: "Choose a session" });
    if (!choice) return;
    if (choice.session) return choice.session;
  } while (cursor);
}

export async function confirmSessionDeletion(connection: ConnectionUI) {
  const { listener, folder } = connection;
  const session = await pickSession(
    connection,
    `Delete a Pi session from ${folder.name}`,
    "No more Pi sessions for this folder in this workspace.",
  );
  if (!session) return;
  const approved = await vscode.window.showWarningMessage(
    `Delete Pi session "${session.title}"?`,
    {
      modal: true,
      detail: `${folder.uri.fsPath}\n\nThis deletes the conversation and stops it if it's running. It won't undo file edits.`,
    },
    "Delete Session",
  );
  if (!approved) return;
  await connection.assertCurrent();
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "Deleting Pi session…" },
    () => deletePiSession(listener, session),
  );
  void vscode.window.showInformationMessage("Pi session deleted.");
}
