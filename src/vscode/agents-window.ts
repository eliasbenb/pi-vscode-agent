import * as vscode from "vscode";
import { probe, type Listener } from "#/ahp/client";
import { PiError } from "#/common";

const AGENTS_HOSTS = "chat.remoteAgentHosts";
const SYNC_IGNORED = "settingsSync.ignoredSettings";

interface Host {
  name: string;
  /** A loopback address, so the token can't reach another machine. */
  address: string;
  listener: Listener;
  assertCurrent(): void;
}

const excluded = (value: unknown) =>
  Array.isArray(value) && value.includes(AGENTS_HOSTS) && !value.includes(`-${AGENTS_HOSTS}`);

/** The Agents window saves its hosts in User Settings, tokens included, so keep them out of Settings Sync. */
async function excludeAgentsFromSync() {
  const config = vscode.workspace.getConfiguration();
  const ignored = config.inspect<unknown[]>(SYNC_IGNORED)?.globalValue ?? [];
  if (!excluded(ignored)) {
    const others = ignored.filter((entry) => entry !== AGENTS_HOSTS && entry !== `-${AGENTS_HOSTS}`);
    await config.update(SYNC_IGNORED, [...others, AGENTS_HOSTS], vscode.ConfigurationTarget.Global);
  }
  if (!excluded(vscode.workspace.getConfiguration().get(SYNC_IGNORED)))
    throw new PiError(
      `Settings Sync still includes ${AGENTS_HOSTS}, so Pi didn't copy the token. Check ${SYNC_IGNORED}.`,
    );
}

/**
 * The Agents window has no API for adding a host, so copy the URL that Agents: Add Remote Agent Host… accepts.
 * `previous` is the address copied last time.
 */
export async function setUpAgentsWindow(host: Host, previous: string | undefined, onCopied: () => Promise<void>) {
  const choice = await vscode.window.showInformationMessage(
    `Use ${host.name} in Agents?`,
    {
      modal: true,
      detail: [
        ...(previous && previous !== host.address ? [`Remove the old entry (${previous}) in Agents first.`] : []),
        `In Agents, run Agents: Add Remote Agent Host…, paste the URL, and name it ${host.name}. Keep this workspace's window open.`,
        "The URL contains a token. Paste it only in Agents, then clear your clipboard. VS Code saves the token in User Settings; Pi keeps the list out of Settings Sync.",
      ].join("\n\n"),
    },
    "Copy URL and Open Agents",
  );
  if (!choice) return;
  host.assertCurrent();
  const url = new URL(`ws://${host.address}/`);
  url.searchParams.set("tkn", host.listener.token);
  await excludeAgentsFromSync();
  await probe(host.listener);
  await onCopied();
  host.assertCurrent();
  await vscode.env.clipboard.writeText(url.toString());
  void Promise.resolve(
    vscode.window.showInformationMessage("URL copied. Paste it in Agents: Add Remote Agent Host…", "Clear Clipboard"),
  )
    .then(async (action) => {
      if (action === "Clear Clipboard" && (await vscode.env.clipboard.readText()) === url.toString())
        await vscode.env.clipboard.writeText("");
    })
    .catch(() => {});
  try {
    await vscode.commands.executeCommand("workbench.action.openAgentsWindow");
  } catch {
    void vscode.window.showInformationMessage(
      "Couldn't open Agents. Open it from the title bar and add the host there.",
    );
  }
}
