import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import * as vscode from "vscode";
import { isRecord, PiError } from "#/common";
import { ifExists } from "#/host/files";
import { SHARED_FILES, SHARED_FOLDERS, syncProfile } from "#/host/profile-sync";
import { type Runtime } from "#/host/runtime";
import { child, desktopFolder, desktopProfile, ifPresent, withDesktopLock } from "#/vscode/desktop";
import { checkTrust } from "#/vscode/workspace";

export const PROFILE_SETTING = "piAgent.profileDirectory";
/** Lets a burst of changes, such as Pi saving several files, sync once. */
const SETTLE = 500;
/**
 * Many sign-in providers reject a refresh token that another host already used. Checking auth.json this often
 * keeps either side at most this far behind the other, even where VS Code doesn't report file changes.
 */
const AUTH_CHECK = 60_000;
/** Where version 1 kept the managed profile's sign-ins, in VS Code's secret storage. */
const LEGACY_SIGN_INS = "pi.credentials";

/** The Pi profile a piAgent.profileDirectory value names, or undefined for the managed profile. */
export function parseProfileDirectory(configured: string | undefined) {
  const directory = configured?.trim();
  if (!directory) return;
  if (!isAbsolute(directory))
    throw new PiError("Use an absolute path for piAgent.profileDirectory, or clear it to use the managed profile.");
  return directory;
}

export function configuredProfile(config = vscode.workspace.getConfiguration()) {
  const value = config.get<unknown>(PROFILE_SETTING);
  return typeof value === "string" ? value.trim() : "";
}

/** The Pi profile piAgent.profileDirectory names, or undefined for the managed profile. */
export function customProfile() {
  return parseProfileDirectory(configuredProfile());
}

/** Asks for a profile folder on this host, starting at `directory` or Pi's own default. */
export async function pickProfileFolder(directory?: string) {
  checkTrust();
  const suggested = directory?.trim();
  const [folder] =
    (await vscode.window.showOpenDialog({
      title: "Choose Profile Folder on This Host",
      openLabel: "Choose Folder",
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      defaultUri: vscode.Uri.file(suggested && isAbsolute(suggested) ? suggested : join(homedir(), ".pi", "agent")),
    })) ?? [];
  if (folder && folder.scheme !== "file") throw new PiError("Choose a folder on the current host.");
  return folder;
}

const text = (data: Uint8Array | undefined) => data && Buffer.from(data).toString("utf8");

function parseObject(json: string) {
  try {
    const value: unknown = JSON.parse(json);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Moves the sign-ins version 1 kept in VS Code's secret storage into the managed profile's auth.json in `root`,
 * where they don't replace the sign-ins it already has.
 */
async function moveLegacySignIns(secrets: vscode.SecretStorage, root: vscode.Uri, assertHeld: () => Promise<void>) {
  const saved = await secrets.get(LEGACY_SIGN_INS);
  if (saved === undefined) return;
  const fs = vscode.workspace.fs;
  const file = child(root, "profile", "auth.json");
  const current = parseObject(text(await ifPresent(fs.readFile(file))) ?? "{}");
  if (!current) return;
  const legacy = parseObject(saved)?.auth;
  if (isRecord(legacy) && Object.keys(legacy).some((provider) => !Object.hasOwn(current, provider))) {
    await assertHeld();
    await fs.createDirectory(child(root, "profile"));
    await fs.writeFile(file, Buffer.from(JSON.stringify({ ...legacy, ...current }, null, 2)));
  }
  await secrets.delete(LEGACY_SIGN_INS);
  await ifPresent(fs.delete(child(root, "credentials.revision")));
}

/**
 * Returns a trigger that runs `work` once `SETTLE` passes without another trigger, until `signal` aborts. Work
 * never overlaps: a trigger while it runs runs it once more afterwards.
 */
function settled(signal: AbortSignal, work: () => Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let again = false;
  const run = async () => {
    if (running) return void (again = true);
    running = true;
    try {
      await work();
    } finally {
      running = false;
      if (again) {
        again = false;
        trigger();
      }
    }
  };
  const trigger = () => {
    if (signal.aborted) return;
    clearTimeout(timer);
    timer = setTimeout(() => void run(), SETTLE);
  };
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  return trigger;
}

/**
 * The profile Pi uses on this host: the one piAgent.profileDirectory names, or else this host's copy of the
 * managed profile. The managed profile lives in Pi's folder next to User Settings, which every window and remote
 * can reach, and each host's copy syncs with it both ways.
 */
export class PiProfile {
  static async open(context: vscode.ExtensionContext, runtime: Runtime, interactive: boolean) {
    const custom = customProfile();
    if (custom) return new PiProfile(custom);
    return new PiProfile(
      runtime.managedProfile,
      await desktopFolder(context.globalState, interactive),
      context.secrets,
    );
  }

  /** auth.json as both sides had it after the last sync. */
  private auth?: string;

  private constructor(
    readonly directory: string,
    /** Pi's folder on the desktop, for the managed profile. */
    private readonly desktop?: vscode.Uri,
    /** Where version 1's sign-ins may still be, until the first sync moves them. */
    private legacySecrets?: vscode.SecretStorage,
  ) {}

  /** The profile piAgent.profileDirectory named, if this isn't the managed profile. */
  get custom() {
    return this.desktop ? undefined : this.directory;
  }

  /** Brings the managed profile and this host's copy up to date with each other. */
  async sync(signal: AbortSignal) {
    const desktop = this.desktop;
    if (!desktop) return;
    const shared = await withDesktopLock(desktop, "profile.lock", signal, async (assertHeld) => {
      if (this.legacySecrets) {
        await moveLegacySignIns(this.legacySecrets, desktop, assertHeld);
        this.legacySecrets = undefined;
      }
      return syncProfile(this.directory, desktopProfile(child(desktop, "profile"), assertHeld), signal);
    });
    this.auth = text(shared.get("auth.json"));
  }

  /** The sign-ins in this host's profile, as the text of its auth.json. */
  signIns() {
    return ifExists(readFile(join(this.directory, "auth.json"), "utf8"));
  }

  /** Whether auth.json changed on either side since the last sync. */
  private async authChanged(desktop: vscode.Uri) {
    const [host, remote] = await Promise.all([
      this.signIns(),
      ifPresent(vscode.workspace.fs.readFile(child(desktop, "profile", "auth.json"))),
    ]);
    return host !== this.auth || text(remote) !== this.auth;
  }

  /**
   * Keeps the managed profile in sync until `signal` aborts: when either side changes, when auth.json changes,
   * and when the window regains focus in case another window changed the desktop. Calls `onSynced` after each
   * sync, with the error if it failed.
   */
  watch(signal: AbortSignal, onSynced: (error?: unknown) => void) {
    const root = this.desktop;
    if (!root) return;
    const sync = settled(signal, async () => {
      try {
        await this.sync(signal);
        if (!signal.aborted) onSynced();
      } catch (error) {
        if (!signal.aborted) onSynced(error);
      }
    });
    const host = vscode.Uri.file(this.directory);
    // The host's copy also holds the packages Pi installs, so watch only what syncs rather than the whole folder.
    const watchers = [
      new vscode.RelativePattern(host, `{${SHARED_FILES.join(",")}}`),
      ...SHARED_FOLDERS.map((folder) => new vscode.RelativePattern(child(host, folder), "**")),
      new vscode.RelativePattern(child(root, "profile"), "**"),
    ].map((pattern) => vscode.workspace.createFileSystemWatcher(pattern));
    const authCheck = setInterval(
      () =>
        void this.authChanged(root).then(
          (changed) => changed && sync(),
          () => {},
        ),
      AUTH_CHECK,
    );
    const subscriptions = [
      ...watchers,
      ...watchers.flatMap((watcher) => [
        watcher.onDidCreate(sync),
        watcher.onDidChange(sync),
        watcher.onDidDelete(sync),
      ]),
      vscode.window.onDidChangeWindowState(({ focused }) => focused && sync()),
    ];
    signal.addEventListener(
      "abort",
      () => {
        clearInterval(authCheck);
        for (const subscription of subscriptions) subscription.dispose();
      },
      { once: true },
    );
  }

  /** Opens the profile in a new window, once the managed profile's copy is up to date. */
  async openFolder(signal: AbortSignal) {
    await this.sync(signal);
    const folder = vscode.Uri.file(this.directory);
    const info = await ifPresent(vscode.workspace.fs.stat(folder));
    if (!info || !(info.type & vscode.FileType.Directory))
      throw new PiError("The configured profile folder doesn't exist on this host.");
    await vscode.commands.executeCommand("vscode.openFolder", folder, { forceNewWindow: true });
  }
}
