import { mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import * as vscode from "vscode";
import { isRecord, PiError } from "#/common";
import { ifExists } from "#/host/files";
import { parseProfileDirectory, writeProfileConfig } from "#/host/profile";
import { type Runtime } from "#/host/runtime";
import { ifPresent } from "#/vscode/desktop";
import { chooseLogin } from "#/vscode/login";
import { fileProfileProviders, ManagedProfile } from "#/vscode/managed-profile";
import { checkEnvironment, checkTrust } from "#/vscode/workspace";

export const PROFILE_SETTING = "piAgent.profileDirectory";

export async function pickHostProfileFolder(title: string, openLabel: string, directory?: string) {
  checkTrust();
  const suggested = directory?.trim();
  const [folder] =
    (await vscode.window.showOpenDialog({
      title,
      openLabel,
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      defaultUri: vscode.Uri.file(suggested && isAbsolute(suggested) ? suggested : join(homedir(), ".pi", "agent")),
    })) ?? [];
  if (folder && folder.scheme !== "file") throw new PiError("Choose a folder on the current host.");
  return folder;
}

export function configuredProfile(config = vscode.workspace.getConfiguration()) {
  const value = config.get<unknown>(PROFILE_SETTING);
  return typeof value === "string" ? value.trim() : "";
}

/** The Pi profile piAgent.profileDirectory names, or undefined for the managed profile. */
export function customProfile() {
  return parseProfileDirectory(configuredProfile());
}

const DAY = 86_400_000;

export class ProfileCommands {
  /** Throwaway profiles that Pi: Sign In is signing in to. */
  private readonly logins = new Set<string>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly runtime: Runtime,
    private readonly signal: AbortSignal,
    private readonly ui: {
      /** Shows a message with a button for each Pi command it names. */
      notify(message: string): void;
      report(error: unknown): void;
    },
  ) {}

  private offerRestart(message: string) {
    this.ui.notify(`${message} Run Pi: Restart Host to apply it.`);
  }

  private async piNode() {
    if (!(await this.runtime.installed())) throw new PiError("Pi isn't installed here yet. Run Pi: Set Up Chat first.");
    const tools = await this.runtime.resolveNode(false, this.signal);
    if (!tools) throw new PiError("Node.js is missing. Run Pi: Restart Host to set it up.");
    return tools.node;
  }

  async signIn() {
    checkEnvironment();
    const node = await this.piNode();
    const custom = customProfile();
    if (custom) {
      const login = await this.openLogin(node, custom);
      if (login) this.ui.notify(`${login.steps}, then run Pi: Restart Host.`);
      return;
    }
    // Pi signs in to a throwaway copy of the managed profile. Its sign-ins then move to VS Code's secret storage.
    const managed = await ManagedProfile.open(this.context, true);
    const directory = await this.loginProfile(managed);
    const login = await this.openLogin(node, directory).catch(async (error: unknown) => {
      await this.discard(directory);
      throw error;
    });
    if (!login) return this.discard(directory);
    const closed = vscode.window.onDidCloseTerminal((terminal) => {
      if (terminal !== login.terminal) return;
      closed.dispose();
      this.importLogin(directory, managed).catch((error: unknown) => this.ui.report(error));
    });
    this.context.subscriptions.push(closed);
    void vscode.window.showInformationMessage(`${login.steps}, then exit Pi or close the terminal.`);
  }

  private async openLogin(node: string, profile: string) {
    const providers = await this.runtime.loginProviders(node, profile, this.signal).catch(() => []);
    const login = await chooseLogin(providers);
    this.signal.throwIfAborted();
    if (!login) return;
    const terminal = vscode.window.createTerminal({
      name: "Pi Login",
      shellPath: node,
      shellArgs: [this.runtime.piCli, ...login.args],
      env: { NODE_OPTIONS: null, NODE_PATH: null, PI_CODING_AGENT_DIR: profile },
    });
    terminal.show();
    return { terminal, steps: login.manual ? "Run /login in the Pi terminal" : "Finish signing in in the Pi terminal" };
  }

  private async loginProfile(managed: ManagedProfile) {
    // A window that closed during a sign-in leaves its profile behind.
    for (const name of await readdir(this.runtime.storage)) {
      const path = join(this.runtime.storage, name);
      if (name.startsWith("login-") && Date.now() - (await stat(path)).mtimeMs > DAY)
        await rm(path, { recursive: true, force: true });
    }
    const directory = await mkdtemp(join(this.runtime.storage, "login-"));
    this.logins.add(directory);
    await writeProfileConfig(directory, await managed.configFiles());
    return directory;
  }

  private async discard(directory: string) {
    this.logins.delete(directory);
    await rm(directory, { recursive: true, force: true });
  }

  private async importLogin(directory: string, managed: ManagedProfile) {
    try {
      const text = await readFile(join(directory, "auth.json"), "utf8").catch(() => undefined);
      const signedIn: unknown = text ? JSON.parse(text) : {};
      if (!isRecord(signedIn) || !Object.keys(signedIn).length) return;
      await managed.update((auth) => ({ ...auth, ...signedIn }), this.signal);
      this.offerRestart("Pi saved your sign-in for every workspace.");
    } finally {
      await this.discard(directory);
    }
  }

  async signOut() {
    checkTrust();
    const custom = customProfile();
    const target = custom
      ? { kind: "custom" as const, directory: custom }
      : { kind: "managed" as const, profile: await ManagedProfile.open(this.context, true) };
    const providers =
      target.kind === "custom"
        ? await fileProfileProviders(vscode.Uri.file(target.directory))
        : await target.profile.providers(this.signal);
    if (!providers.length) {
      void vscode.window.showInformationMessage("Pi isn't signed in to any provider.");
      return;
    }
    const provider = await vscode.window.showQuickPick(providers, {
      title: "Sign Out",
      placeHolder: custom
        ? "Choose a provider to sign out of in this profile"
        : "Choose a provider to sign out of in every workspace",
    });
    if (!provider) return;
    if (target.kind === "custom") {
      checkEnvironment();
      await this.runtime.logout(await this.piNode(), target.directory, provider, this.signal);
    } else {
      await target.profile.update(
        (auth) => Object.fromEntries(Object.entries(auth).filter(([id]) => id !== provider)),
        this.signal,
      );
    }
    this.offerRestart(`Pi signed out of ${provider}.`);
  }

  async importProfile() {
    const source = await pickHostProfileFolder("Import into Managed Profile", "Import Pi Profile", configuredProfile());
    if (!source) return;
    const managed = await ManagedProfile.open(this.context, true);
    const managedFolders = [this.runtime.managedProfile];
    if (!vscode.env.remoteName) managedFolders.push(managed.folder.fsPath);
    const [sourcePath, ...destinations] = await Promise.all([
      realpath(source.fsPath),
      ...managedFolders.map((directory) => ifExists(realpath(directory))),
    ]);
    if (destinations.includes(sourcePath))
      throw new PiError("Choose a separate Pi profile, not the managed profile or its host copy.");
    const existing = await managed.providers(this.signal);
    const replace = "Replace";
    const answer = await vscode.window.showWarningMessage(
      `Replace the managed profile's sign-ins, settings.json, and models.json with those from ${source.fsPath}?`,
      { modal: true, detail: existing.length ? `You're signed in to: ${existing.join(", ")}.` : undefined },
      replace,
    );
    if (answer !== replace) return;
    const { files, providers } = await managed.copyFrom(source, this.signal);
    const imported = providers.length ? [...files, `${providers.length} sign-in(s)`] : files;
    const message = `Pi imported ${imported.join(", ")} into the managed profile.`;
    if (configuredProfile()) this.ui.notify(`${message} Clear the profile directory in Pi: Edit Profile to use it.`);
    else this.offerRestart(message);
  }

  async revealManagedProfile() {
    checkTrust();
    const { folder } = await ManagedProfile.open(this.context, true);
    await vscode.workspace.fs.createDirectory(folder);
    await vscode.commands.executeCommand("revealFileInOS", folder);
  }

  async openHostProfile(configured?: string) {
    checkTrust();
    const custom = parseProfileDirectory(configured);
    const folder = vscode.Uri.file(custom ?? this.runtime.managedProfile);
    const info = await ifPresent(vscode.workspace.fs.stat(folder));
    if (!info || !(info.type & vscode.FileType.Directory))
      throw new PiError(
        custom
          ? "The configured profile folder doesn't exist on this host."
          : "The managed profile hasn't been copied to this host yet. Run Pi: Restart Host first.",
      );
    await vscode.commands.executeCommand("vscode.openFolder", folder, { forceNewWindow: true });
  }

  async dispose() {
    await Promise.allSettled([...this.logins].map((directory) => this.discard(directory)));
  }
}
