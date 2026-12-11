import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import * as vscode from "vscode";
import { isRecord, PiError } from "#/common";
import { type CredentialSource, type HeldCredentials } from "#/host/credentials/source";
import { PROFILE_CONFIG_FILES, type ProfileConfig } from "#/host/profile";
import { syncManagedProfile } from "#/host/profile-sync";
import { child, DESKTOP_LOCK_TTL, desktopFolder, ifPresent, withDesktopLock } from "#/vscode/desktop";
import { readProfileTree } from "#/vscode/profile-files";

const SECRET = "pi.credentials";
const REVISION = "credentials.revision";
/** How long another window's secret write can take to reach this one. */
const PROPAGATION = 5000;

type Auth = Record<string, unknown>;
interface Stored {
  revision: string;
  auth: Auth;
}

async function readProfileText(folder: vscode.Uri, name: string) {
  const data = await ifPresent(vscode.workspace.fs.readFile(child(folder, name)));
  return data && Buffer.from(data).toString("utf8");
}

async function readProfileConfig(folder: vscode.Uri): Promise<ProfileConfig> {
  const files: ProfileConfig = {};
  for (const name of PROFILE_CONFIG_FILES) {
    const text = await readProfileText(folder, name);
    if (text !== undefined) files[name] = text;
  }
  return files;
}

function parseAuth(text: string): Auth {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new PiError("Pi's credential file is not valid JSON.");
  }
  if (!isRecord(value)) throw new PiError("Pi's credentials must be a JSON object.");
  return value;
}

export async function fileProfileProviders(folder: vscode.Uri) {
  const text = await readProfileText(folder, "auth.json");
  return (text === undefined ? [] : Object.keys(parseAuth(text))).filter((id) => id && !id.startsWith("-")).sort();
}

function parseStored(text: string | undefined): Stored | undefined {
  if (!text) return;
  const value: unknown = JSON.parse(text);
  if (isRecord(value) && typeof value.revision === "string" && isRecord(value.auth))
    return { revision: value.revision, auth: value.auth };
  throw new PiError("Pi's saved credentials are unreadable. Run Pi: Sign In again.");
}

/**
 * The profile Pi uses unless piAgent.profileDirectory names another. Its sign-ins are in VS Code's secret storage
 * and its editable files in Pi's folder next to User Settings, so every window and remote shares them.
 */
export class ManagedProfile implements CredentialSource {
  static async open(context: vscode.ExtensionContext, interactive: boolean) {
    return new ManagedProfile(context.secrets, await desktopFolder(context.globalState, interactive));
  }

  readonly folder: vscode.Uri;

  constructor(
    private readonly secrets: vscode.SecretStorage,
    private readonly root: vscode.Uri,
  ) {
    this.folder = child(root, "profile");
  }

  private async revision() {
    const data = await ifPresent(vscode.workspace.fs.readFile(child(this.root, REVISION)));
    return data && Buffer.from(data).toString("utf8");
  }

  /** Secret storage reaches other windows late. The revision file on disk says which write is current. */
  private async current(signal: AbortSignal) {
    const expected = await this.revision();
    const deadline = Date.now() + PROPAGATION;
    for (;;) {
      const stored = parseStored(await this.secrets.get(SECRET));
      if (stored?.revision === expected || Date.now() >= deadline) return stored;
      await delay(100, undefined, { signal });
    }
  }

  async read(signal: AbortSignal) {
    const stored = await this.current(signal);
    return stored && JSON.stringify(stored.auth);
  }

  lock(signal: AbortSignal) {
    const granted = Promise.withResolvers<HeldCredentials>();
    const done = withDesktopLock(this.root, "credentials.lock", signal, async (assertHeld) => {
      const stored = await this.current(signal);
      const decision = Promise.withResolvers<string | undefined>();
      const release = () => decision.resolve(undefined);
      const expiry = setTimeout(release, DESKTOP_LOCK_TTL - 5000);
      signal.addEventListener("abort", release, { once: true });
      if (signal.aborted) release();
      granted.resolve({
        text: stored && JSON.stringify(stored.auth),
        commit: async (next) => {
          decision.resolve(next);
          await done;
        },
      });
      const next = await decision.promise;
      clearTimeout(expiry);
      signal.removeEventListener("abort", release);
      if (next === undefined) return;
      const revision = randomUUID();
      const auth = parseAuth(next);
      await assertHeld();
      await this.secrets.store(SECRET, JSON.stringify({ revision, auth }));
      await vscode.workspace.fs.writeFile(child(this.root, REVISION), Buffer.from(revision, "utf8"));
    });
    done.catch((error: unknown) => granted.reject(error));
    return granted.promise;
  }

  async update(change: (auth: Auth) => Auth | undefined, signal: AbortSignal) {
    const held = await this.lock(signal);
    let next: Auth | undefined;
    try {
      next = change(held.text ? parseAuth(held.text) : {});
    } finally {
      await held.commit(next && JSON.stringify(next));
    }
  }

  async providers(signal: AbortSignal) {
    const text = await this.read(signal);
    return Object.keys(text ? parseAuth(text) : {}).sort();
  }

  configFiles() {
    return readProfileConfig(this.folder);
  }

  /** Refreshes the managed profile files on the machine where Pi runs. */
  syncTo(directory: string, signal: AbortSignal) {
    return syncManagedProfile(directory, (held) => readProfileTree(this.folder, held), signal);
  }

  /** Replaces this profile's sign-ins, settings and models with those of the Pi profile in `source`. */
  async copyFrom(source: vscode.Uri, signal: AbortSignal) {
    const fs = vscode.workspace.fs;
    const authText = await readProfileText(source, "auth.json");
    const files = await readProfileConfig(source);
    const auth = authText === undefined ? {} : parseAuth(authText);
    for (const text of Object.values(files)) JSON.parse(text);
    if (authText === undefined && !Object.keys(files).length)
      throw new PiError("That folder has no auth.json, settings.json, or models.json.");
    await fs.createDirectory(this.folder);
    for (const name of PROFILE_CONFIG_FILES) {
      const uri = child(this.folder, name);
      const text = files[name];
      if (text === undefined) await ifPresent(fs.delete(uri, { useTrash: false }));
      else await fs.writeFile(uri, Buffer.from(text, "utf8"));
    }
    await this.update(() => auth, signal);
    return { providers: Object.keys(auth).sort(), files: Object.keys(files) };
  }
}
