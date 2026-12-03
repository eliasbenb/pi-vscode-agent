import { isRecord as isObject, PiError } from "#/common";

export const HOSTS_KEY = "chat.workspaceRemoteAgentHosts";
export const ENABLED_KEY = "chat.remoteAgentHostsEnabled";
export const SYNC_KEY = "settingsSync.ignoredSettings";
export const PI_HOST_NAME = "pi-vscode-agent";

export interface Host {
  name: string;
  address: string;
  connectionToken: string;
}
export interface RegistrationStore {
  read(): unknown[];
  write(value: unknown[] | undefined, phase: "register" | "remove"): PromiseLike<void>;
  excludeFromSync(): Promise<void>;
  checkAvailable(): void;
}
export interface Journal {
  read(): Promise<Host[]>;
  write(entries: Host[]): PromiseLike<void>;
}

export function readJournal(stored: string | undefined): Host[] {
  if (!stored) return [];
  try {
    const entries: unknown = JSON.parse(stored);
    if (
      Array.isArray(entries) &&
      entries.every(
        (entry: unknown): entry is Host =>
          isObject(entry) &&
          Object.keys(entry).length === 3 &&
          typeof entry.name === "string" &&
          typeof entry.address === "string" &&
          typeof entry.connectionToken === "string",
      )
    )
      return entries;
  } catch {
    /* Do not guess which settings entries are ours. */
  }
  throw new PiError(
    "Pi's saved Chat registration is unreadable. Check chat.workspaceRemoteAgentHosts in User Settings; no entries were changed.",
  );
}
export function matches(entry: unknown, host: Host) {
  return (
    isObject(entry) &&
    Object.keys(entry).length === 3 &&
    entry.name === host.name &&
    entry.address === host.address &&
    entry.connectionToken === host.connectionToken
  );
}
function resemblesOwnedEntry(entry: unknown, host: Host) {
  // Use the token to recognize edited entries. Only the old hashed name identified a workspace.
  return (
    isObject(entry) &&
    (entry.connectionToken === host.connectionToken ||
      (/^Pi \(pi-vscode-agent · [a-f0-9]{10}\)$/.test(host.name) && entry.name === host.name))
  );
}
function endpoint(value: string) {
  try {
    const url = new URL(value.includes("://") ? value : `ws://${value}`);
    const port = url.port || (url.protocol === "wss:" || url.protocol === "https:" ? "443" : "80");
    const host = url.hostname === "localhost" ? "127.0.0.1" : url.hostname;
    return `${host}:${port}`;
  } catch {
    return value;
  }
}

export class SettingsRegistration {
  constructor(
    private readonly settings: RegistrationStore,
    private readonly journal: Journal,
  ) {}

  async register(host: Host) {
    this.settings.checkAvailable();
    await this.settings.excludeFromSync();
    const owned = await this.journal.read();
    const existing = this.settings.read();
    const others = existing.filter((entry) => !owned.some((snapshot) => matches(entry, snapshot)));
    if (
      others.some(
        (entry) =>
          isObject(entry) &&
          (entry.connectionToken === host.connectionToken ||
            owned.some((snapshot) => resemblesOwnedEntry(entry, snapshot)) ||
            (typeof entry.address === "string" && endpoint(entry.address) === endpoint(host.address))),
      )
    ) {
      throw new PiError(
        "A user-edited Pi entry exists or another host uses this address. Check chat.workspaceRemoteAgentHosts or choose another port.",
      );
    }
    if (existing.length === others.length + 1 && existing.some((entry) => matches(entry, host))) return;
    // Journal the old and new entries so cleanup can recover after a crash.
    await this.journal.write([...owned.filter((entry) => !matches(entry, host)), host]);
    try {
      this.settings.checkAvailable();
      if (JSON.stringify(this.settings.read()) !== JSON.stringify(existing)) {
        throw new PiError(
          "Chat host settings changed in another window. Restart Pi to retry without overwriting those changes.",
        );
      }
    } catch (error) {
      // No settings write was attempted. Don't claim a concurrently added entry.
      await this.journal.write(owned);
      throw error;
    }
    // VS Code has no compare-and-swap. Keep the journal if the settings write fails.
    await this.settings.write([...others, host], "register");
    this.settings.checkAvailable();
    if (!this.settings.read().some((entry) => matches(entry, host))) {
      throw new PiError("The Pi host registration did not persist. Check User Settings and restart Pi.");
    }
    await this.journal.write([host]);
  }

  async remove() {
    const owned = await this.journal.read();
    if (!owned.length) return false;
    const existing = this.settings.read();
    const others = existing.filter((entry) => !owned.some((snapshot) => matches(entry, snapshot)));
    if (others.length !== existing.length) await this.settings.write(others.length ? others : undefined, "remove");
    const after = this.settings.read();
    if (after.some((entry) => owned.some((snapshot) => matches(entry, snapshot)))) {
      throw new PiError(
        "Could not remove the managed Pi entry. Check User Settings for chat.workspaceRemoteAgentHosts.",
      );
    }
    const edited = after.some((entry) => owned.some((snapshot) => resemblesOwnedEntry(entry, snapshot)));
    if (!edited) await this.journal.write([]);
    return edited;
  }
}
