// Files on the person's computer. Pi can run in WSL, a container or over SSH, so these go through VS Code's
// file system rather than node:fs.
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import * as vscode from "vscode";
import { PiError } from "#/common";

const FOLDER = "pi.desktopFolder";
/** How long a window may hold a desktop lock. */
export const DESKTOP_LOCK_TTL = 30_000;

export const child = (uri: vscode.Uri, ...parts: string[]) => vscode.Uri.joinPath(uri, ...parts);

/** Resolves to undefined instead of rejecting when the file doesn't exist. */
export async function ifPresent<T>(work: PromiseLike<T>) {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof vscode.FileSystemError) || error.code !== "FileNotFound") throw error;
  }
}

function tabUri(tab: vscode.Tab) {
  const input = tab.input;
  if (input instanceof vscode.TabInputText) return input.uri;
  if (input instanceof vscode.TabInputTextDiff) return input.modified;
}

const openTabs = () => vscode.window.tabGroups.all.flatMap((group) => group.tabs);

/**
 * Opens one of VS Code's own files with the command that shows it, since a remote extension host can't name its
 * path. The editor closes afterwards unless it was already open.
 */
export async function withDesktopDocument<T>(
  command: string,
  matches: (uri: vscode.Uri) => boolean,
  name: string,
  work: (document: vscode.TextDocument) => Promise<T>,
) {
  const open = new Set(openTabs().map((tab) => tabUri(tab)?.toString()));
  await vscode.commands.executeCommand(command);
  let document: vscode.TextDocument | undefined;
  // The editor reaches this extension host shortly after the command returns.
  for (let attempt = 0; attempt < 30 && !document; attempt++) {
    const active = vscode.window.activeTextEditor?.document;
    if (active && matches(active.uri)) document = active;
    else await delay(100);
  }
  if (!document) throw new PiError(`Couldn't open ${name}. Try again.`);
  const uri = document.uri.toString();
  try {
    return await work(document);
  } finally {
    if (!open.has(uri) && !document.isDirty)
      await Promise.resolve(
        vscode.window.tabGroups.close(openTabs().filter((tab) => tabUri(tab)?.toString() === uri)),
      ).catch(() => {});
  }
}

const isApplicationSettings = (uri: vscode.Uri) =>
  uri.scheme === "vscode-userdata" && uri.path.endsWith("/settings.json") && !uri.query && !uri.fragment;

/**
 * Pi's folder next to User Settings, which every window and remote shares. Finding it the first time opens User
 * Settings, so only do that when the person is setting Pi up.
 */
export async function desktopFolder(state: vscode.Memento, interactive: boolean) {
  const saved = state.get<string>(FOLDER);
  if (typeof saved === "string") {
    const folder = vscode.Uri.parse(saved);
    if (folder.scheme === "vscode-userdata") return folder;
  }
  if (!interactive) throw new PiError("Run Pi: Set Up Chat to set up Pi for this VS Code profile.");
  const settings = await withDesktopDocument(
    "workbench.action.openApplicationSettingsJson",
    isApplicationSettings,
    "User Settings",
    async (document) => document.uri,
  );
  const folder = child(settings, "..", ".pi-vscode-agent");
  await state.update(FOLDER, folder.toString());
  return folder;
}

/**
 * A lock shared by every window, whichever machine its extension host runs on. A window claims `root/name` by
 * renaming its own claim directory onto it, which fails while another window's claim is there.
 *
 * `work` must call `assertHeld` before each write it makes under the lock.
 */
export async function withDesktopLock<T>(
  root: vscode.Uri,
  name: string,
  signal: AbortSignal,
  work: (assertHeld: () => Promise<void>) => Promise<T>,
) {
  const fs = vscode.workspace.fs;
  const id = `claim-${randomUUID()}`;
  const lock = child(root, name);
  const staging = child(root, id);
  const marker = child(staging, id);
  const remove = (uri: vscode.Uri) => ifPresent(fs.delete(uri, { recursive: false, useTrash: false }));
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(DESKTOP_LOCK_TTL + 5000)]);
  signal.throwIfAborted();
  await fs.createDirectory(staging);
  let claimedAt: number;
  try {
    for (;;) {
      signal.throwIfAborted();
      if (deadline.aborted) throw new PiError("Another Pi window is busy. Try again in a moment.");
      await fs.writeFile(marker, new Uint8Array());
      // Claims are aged by the desktop's clock, which a remote extension host's may not match.
      const { mtime } = await fs.stat(marker);
      claimedAt = performance.now();
      try {
        await fs.rename(staging, lock, { overwrite: false });
        break;
      } catch (error) {
        const claims = await ifPresent(fs.readDirectory(lock));
        if (!claims && error instanceof vscode.FileSystemError && error.code === "NoPermissions") throw error;
        for (const [claim] of claims ?? []) {
          if (!/^claim-[a-f0-9-]+$/.test(claim)) continue;
          const info = await ifPresent(fs.stat(child(lock, claim)));
          if (info && mtime - info.mtime >= DESKTOP_LOCK_TTL) await remove(child(lock, claim));
        }
        // Without `recursive`, this only removes a lock whose claim just expired.
        if (claims) await remove(lock).catch(() => {});
        await delay(150, undefined, { signal });
      }
    }
  } catch (error) {
    await fs.delete(staging, { recursive: true, useTrash: false }).then(undefined, () => {});
    throw error;
  }
  const own = child(lock, id);
  const assertHeld = async () => {
    if (!(await ifPresent(fs.stat(own))) || performance.now() - claimedAt >= DESKTOP_LOCK_TTL)
      throw new PiError("Pi took too long and another window may have taken over. Try again.");
  };
  try {
    await assertHeld();
    return await work(assertHeld);
  } finally {
    await remove(own).catch(() => {});
    await remove(lock).catch(() => {});
  }
}
