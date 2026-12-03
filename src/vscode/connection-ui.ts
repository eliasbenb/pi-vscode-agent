import * as vscode from "vscode";
import { probe } from "#/ahp/client";
import { deletePiSession, listPiSessionPage, type SavedPiSession } from "#/ahp/sessions";
import { PiError } from "#/common";
import { agentsConnectionUrl, AGENTS_HOSTS_KEY } from "#/connection/agents-window";
import { PI_HOST_NAME, type Host } from "#/connection/registration";
import { excludeHostListFromSync, hostListExcludedFromSync } from "#/vscode/settings";

const OPEN_AGENTS = "workbench.action.openAgentsWindow";
const HOME = "https://github.com/eliasbenb/pi-vscode-agent";

interface ConnectionUI {
  folder: vscode.WorkspaceFolder;
  registration: Host;
  listener: { port: number; token: string; directory: string; signal: AbortSignal };
  assertCurrent(): void;
}

export async function setupAgentsWindow(
  connection: ConnectionUI,
  previous: string | undefined,
  saveAddress: (address: string) => Promise<void>,
) {
  const { registration, listener } = connection;
  const choice = await vscode.window.showInformationMessage(
    "Add this Pi host to the Agents window",
    {
      modal: true,
      detail: [
        `Address: ${registration.address}. Keep the project window open to keep Pi and its port forward running.`,
        previous && previous !== registration.address
          ? `Remove the old Pi entry (${previous}) from Agents before adding this address.`
          : "Skip this if Pi already works in Agents.",
        `Run Agents: Add Remote Agent Host… and paste the URL. Use ${PI_HOST_NAME} as the name.`,
        "The URL includes a token. Paste it only into that prompt and clear the clipboard afterward. VS Code saves the token in plaintext User Settings. Pi excludes the Agents host list from Settings Sync.",
      ].join("\n\n"),
    },
    "Copy URL and Open Agents",
  );
  if (!choice) return;
  connection.assertCurrent();
  const url = agentsConnectionUrl(registration);
  await excludeHostListFromSync(AGENTS_HOSTS_KEY);
  await probe(listener.port, listener.token, listener.signal);
  await saveAddress(registration.address);
  connection.assertCurrent();
  if (!hostListExcludedFromSync(AGENTS_HOSTS_KEY))
    throw new PiError("The Agents host list's Settings Sync exclusion changed. No connection token was copied.");
  await vscode.env.clipboard.writeText(url);
  void Promise.resolve(
    vscode.window.showInformationMessage(
      "Pi URL copied. In the Agents window, run Agents: Add Remote Agent Host… and paste it. Clear the clipboard when done.",
      "Clear Copied URL",
      "Setup Guide",
    ),
  )
    .then(async (action) => {
      if (action === "Clear Copied URL" && (await vscode.env.clipboard.readText()) === url)
        await vscode.env.clipboard.writeText("");
      if (action === "Setup Guide")
        await vscode.env.openExternal(vscode.Uri.parse(`${HOME}#connect-to-the-agents-window`));
    })
    .catch(() => {});
  try {
    await vscode.commands.executeCommand(OPEN_AGENTS);
  } catch {
    void vscode.window.showInformationMessage(
      "Open the Agents window from the title bar or Chat: Open Agents Window, then add the Pi host there.",
    );
  }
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
