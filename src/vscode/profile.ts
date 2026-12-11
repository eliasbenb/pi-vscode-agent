import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import * as vscode from "vscode";
import { isRecord, PiError } from "#/common";
import { parseProfileDirectory, PROFILE_FILES, writeProfileFiles } from "#/host/profile";
import { type Runtime } from "#/host/runtime";
import { child, ifPresent } from "#/vscode/desktop";
import { chooseLogin } from "#/vscode/login";
import { ManagedProfile } from "#/vscode/managed-profile";
import { checkEnvironment, checkTrust } from "#/vscode/workspace";

export const PROFILE_SETTING = "piAgent.profileDirectory";

/** The Pi profile piAgent.profileDirectory names, or undefined for the managed profile. */
export function customProfile() {
  return parseProfileDirectory(vscode.workspace.getConfiguration().get<string>(PROFILE_SETTING));
}

const DAY = 86_400_000;

export class ProfileCommands {
  /** Files open from Edit Profile, so saving one offers a restart. */
  private readonly editing = new Set<string>();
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

  watchSaves() {
    return vscode.workspace.onDidSaveTextDocument((document) => {
      if (this.editing.has(document.uri.toString())) this.offerRestart("Pi reads its profile when the host starts.");
    });
  }

  async signIn() {
    checkEnvironment();
    if (!(await this.runtime.installed())) throw new PiError("Pi isn't installed here yet. Run Pi: Set Up Chat first.");
    const tools = await this.runtime.resolveNode(false, this.signal);
    if (!tools) throw new PiError("Node.js is missing. Run Pi: Restart Host to set it up before signing in.");
    const { node } = tools;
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
    await writeProfileFiles(directory, await managed.files());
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
    if (customProfile())
      throw new PiError("Pi uses the profile in piAgent.profileDirectory. Sign out with Pi in that profile.");
    const managed = await ManagedProfile.open(this.context, true);
    const providers = await managed.providers(this.signal);
    if (!providers.length) {
      void vscode.window.showInformationMessage("Pi isn't signed in to any provider.");
      return;
    }
    const provider = await vscode.window.showQuickPick(providers, {
      title: "Sign Out",
      placeHolder: "Choose a provider to sign out of in every workspace",
    });
    if (!provider) return;
    await managed.update(
      (auth) => Object.fromEntries(Object.entries(auth).filter(([id]) => id !== provider)),
      this.signal,
    );
    this.offerRestart(`Pi signed out of ${provider}.`);
  }

  async importProfile() {
    checkTrust();
    if (customProfile())
      throw new PiError(
        "Pi uses the profile in piAgent.profileDirectory. Clear it to import into the managed profile.",
      );
    const [source] =
      (await vscode.window.showOpenDialog({
        title: "Import Profile",
        openLabel: "Import Pi Profile",
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        defaultUri: vscode.Uri.file(join(homedir(), ".pi", "agent")),
      })) ?? [];
    if (!source) return;
    const managed = await ManagedProfile.open(this.context, true);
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
    this.offerRestart(`Pi imported ${imported.join(", ")}.`);
  }

  async editProfile() {
    checkTrust();
    const custom = customProfile();
    const folder = custom ? vscode.Uri.file(custom) : (await ManagedProfile.open(this.context, true)).folder;
    const descriptions = {
      "settings.json": "Default model, thinking level, and other Pi settings",
      "models.json": "Custom providers and models",
    };
    const choice = await vscode.window.showQuickPick<vscode.QuickPickItem & { file?: (typeof PROFILE_FILES)[number] }>(
      [
        ...PROFILE_FILES.map((file) => ({ label: file, description: descriptions[file], file })),
        { label: "", kind: vscode.QuickPickItemKind.Separator },
        { label: custom ? "Use the Managed Profile Instead" : "Use a Pi Profile on This Machine Instead" },
      ],
      {
        title: "Edit Profile",
        placeHolder: custom ? `Pi profile at ${custom}` : "The managed Pi profile, shared by every workspace",
      },
    );
    if (!choice) return;
    if (!choice.file) {
      const command = vscode.env.remoteName ? "workbench.action.openRemoteSettings" : "workbench.action.openSettings";
      await vscode.commands.executeCommand(command, { query: `@id:${PROFILE_SETTING}` });
      return;
    }
    const uri = child(folder, choice.file);
    if (!(await ifPresent(vscode.workspace.fs.stat(uri)))) {
      await vscode.workspace.fs.createDirectory(folder);
      await vscode.workspace.fs.writeFile(uri, Buffer.from("{}\n", "utf8"));
    }
    this.editing.add(uri.toString());
    await vscode.window.showTextDocument(uri);
  }

  async dispose() {
    await Promise.allSettled([...this.logins].map((directory) => this.discard(directory)));
  }
}
