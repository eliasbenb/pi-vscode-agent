import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { applyEdits, modify, parseTree, getNodeValue, type ParseError } from "jsonc-parser";
import * as vscode from "vscode";
import { PiError } from "#/common";
import { ENABLED_KEY, HOSTS_KEY, SYNC_KEY, type Host } from "#/connection/registration";
import {
  fingerprint,
  ownership,
  planRegistration,
  readOwner,
  snapshot,
  type RegistrationOwner,
} from "#/connection/registration-plan";
import { child, DESKTOP_TTL, ifPresent, withDesktopLock, type DesktopTransaction } from "#/vscode/desktop-lock";
import { checkTrust } from "#/vscode/workspace";

const FILES = "pi.desktopSettings";
const DISABLE_AI_KEY = "chat.disableAIFeatures";
const fs = () => vscode.workspace.fs;

export function checkChat() {
  checkTrust();
  const config = vscode.workspace.getConfiguration();
  const hosts = config.inspect(HOSTS_KEY);
  if (!Array.isArray(hosts?.defaultValue) || typeof config.inspect(ENABLED_KEY)?.defaultValue !== "boolean")
    throw new PiError("This version of VS Code doesn't have remote Chat hosts. Update VS Code Stable.");
  if (!config.get<boolean>(ENABLED_KEY) || config.get<boolean>(DISABLE_AI_KEY))
    throw new PiError("Chat or remote hosts are disabled. Check chat.remoteAgentHostsEnabled in User Settings.");
  if (hosts.workspaceValue !== undefined || hosts.workspaceFolderValue !== undefined)
    throw new PiError("The workspace has its own Chat host list. Remove that setting to use Pi.");
}

function array(text: string, key: string): unknown[] {
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, { allowTrailingComma: true });
  const matching = tree?.children?.filter((property) => property.children?.[0]?.value === key) ?? [];
  if (errors.length || tree?.type !== "object" || matching.length > 1)
    throw new PiError("Fix the JSON in User Settings, then run Pi: Set Up Chat again.");
  const node = matching[0]?.children?.[1];
  const value: unknown = node ? getNodeValue(node) : [];
  if (!Array.isArray(value)) throw new PiError(`${key} must be an array in User Settings.`);
  return value;
}

const read = async (uri: vscode.Uri) => Buffer.from(await fs().readFile(uri)).toString("utf8");
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
const excluded = (value: unknown[], key: string) => value.includes(key) && !value.includes(`-${key}`);

async function waitForConfig(predicate: () => boolean, error: string) {
  // File edits and schema registration propagate asynchronously to extension hosts.
  for (let attempt = 0; attempt < 20; attempt++) {
    if (predicate()) return;
    await delay(100);
  }
  throw new PiError(error);
}

const isDesktopSettings = (uri: vscode.Uri | undefined): uri is vscode.Uri =>
  !!uri && uri.scheme === "vscode-userdata" && uri.path.endsWith("/settings.json") && !uri.query && !uri.fragment;

/** Resolve desktop URIs through the native commands, not remote filesystem paths. */
async function settingsUri(command: string) {
  await vscode.commands.executeCommand(command);
  const input = vscode.window.tabGroups?.activeTabGroup.activeTab?.input;
  const uri =
    vscode.TabInputTextDiff && input instanceof vscode.TabInputTextDiff
      ? input.modified
      : vscode.window.activeTextEditor?.document.uri;
  if (!isDesktopSettings(uri))
    throw new PiError("Couldn't find the desktop User Settings file. Open User Settings (JSON) and try again.");
  return uri;
}

type JsonChange = readonly [path: (string | number)[], value: unknown];

async function writeArray(
  tx: DesktopTransaction,
  uri: vscode.Uri,
  before: string,
  key: string,
  value: unknown[],
  changes: JsonChange[],
) {
  const doc = await vscode.workspace.openTextDocument(uri);
  const version = doc.version;
  const formattingOptions = { insertSpaces: true, tabSize: 2, eol: before.includes("\r\n") ? "\r\n" : "\n" };
  const expected = changes.reduce(
    (text, [path, data]) => applyEdits(text, modify(text, path, data, { formattingOptions })),
    before,
  );
  if (!same(array(expected, key), value))
    throw new PiError("Pi couldn't edit User Settings without changing other entries.");
  await tx.check();
  if (before !== (await read(uri)) || doc.isDirty || doc.version !== version || doc.getText() !== before)
    throw new PiError("User Settings changed or have unsaved edits. Save or revert them, then try again.");
  const edit = new vscode.WorkspaceEdit();
  let start = 0;
  let oldEnd = before.length;
  let newEnd = expected.length;
  while (start < oldEnd && start < newEnd && before[start] === expected[start]) start++;
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === expected[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  edit.replace(uri, new vscode.Range(doc.positionAt(start), doc.positionAt(oldEnd)), expected.slice(start, newEnd));
  if (!(await vscode.workspace.applyEdit(edit)) || doc.getText() !== expected)
    throw new PiError("Couldn't edit User Settings. Check the file and try again.");
  // Once applied, finish the verified edit even on cancellation, so we don't leave a dirty token edit behind.
  await tx.assertHeld();
  if (before !== (await read(uri)) || doc.getText() !== expected || !(await doc.save()))
    throw new PiError("Couldn't save User Settings. Check the file and try again.");
  if (!same(array(await read(uri), key), value))
    throw new PiError("The change didn't stick. Check User Settings before trying again.");
}

export class DesktopSettings {
  /** Pi's folder on the desktop, shared by every window and remote. */
  readonly shared: vscode.Uri;
  private readonly ledger: vscode.Uri;
  private readonly owner: vscode.Uri;
  private nextSweep = 0;

  static async open(state: vscode.Memento, interactive: boolean) {
    const saved = state.get<{ app?: string; user?: string }>(FILES);
    if (typeof saved?.app === "string" && typeof saved.user === "string") {
      const app = vscode.Uri.parse(saved.app);
      const user = vscode.Uri.parse(saved.user);
      if (isDesktopSettings(app) && isDesktopSettings(user)) return new DesktopSettings(app, user);
    }
    if (!interactive) throw new PiError("Run Pi: Set Up Chat again for this VS Code profile.");
    const app = await settingsUri("workbench.action.openApplicationSettingsJson");
    const user = await settingsUri("workbench.action.openSettingsJson");
    await state.update(FILES, { app: app.toString(), user: user.toString() });
    return new DesktopSettings(app, user);
  }

  private constructor(
    private readonly app: vscode.Uri,
    private readonly user: vscode.Uri,
  ) {
    this.shared = child(app, "..", ".pi-vscode-agent");
    this.ledger = child(this.shared, fingerprint(user.toString()));
    this.owner = child(this.ledger, `owner-${randomUUID()}`);
  }

  private async transaction<T>(signal: AbortSignal, work: (tx: DesktopTransaction) => Promise<T>) {
    signal.throwIfAborted();
    await fs().createDirectory(this.ledger);
    return withDesktopLock(this.shared, signal, work);
  }

  private async exclude(tx: DesktopTransaction, key: string) {
    await waitForConfig(
      () => Array.isArray(vscode.workspace.getConfiguration().inspect(SYNC_KEY)?.defaultValue),
      "This VS Code build cannot exclude the host list from Settings Sync.",
    );
    const before = await read(this.app);
    const sync = array(before, SYNC_KEY);
    if (!excluded(sync, key)) {
      const value = [...sync.filter((entry) => entry !== `-${key}` && entry !== key), key];
      await writeArray(tx, this.app, before, SYNC_KEY, value, [[[SYNC_KEY], value]]);
    }
    await waitForConfig(
      () => this.effectiveExclusion(key),
      "The Settings Sync exclusion is not active. No token was shared.",
    );
  }

  excludeFromSync(key: string, signal: AbortSignal) {
    return this.transaction(signal, (tx) => this.exclude(tx, key));
  }

  private async records(tx: DesktopTransaction) {
    const now = tx.now();
    const result: { uri: vscode.Uri; owner: RegistrationOwner; active: boolean }[] = [];
    for (const [name] of await fs().readDirectory(this.ledger)) {
      if (!/^owner-[a-f0-9-]+$/.test(name)) continue;
      const uri = child(this.ledger, name);
      const [text, info] = await Promise.all([read(uri), fs().stat(uri)]);
      const owner = readOwner(text);
      result.push({ uri, owner, active: !owner.released && now - info.mtime < DESKTOP_TTL });
    }
    return result;
  }

  private async writeOwner(tx: DesktopTransaction, owner: RegistrationOwner) {
    // Journal before publishing a token. A failed edit is recoverable; a torn journal is not.
    const temp = child(this.ledger, `pending-${randomUUID()}`);
    try {
      await tx.check();
      await fs().writeFile(temp, Buffer.from(JSON.stringify(owner), "utf8"));
      await tx.check();
      await fs().rename(temp, this.owner, { overwrite: true });
    } finally {
      await ifPresent(fs().delete(temp, { useTrash: false })).catch(() => {});
    }
  }

  private async reconcile(
    tx: DesktopTransaction,
    next?: Host,
    release = false,
    replace: ReadonlySet<string> = new Set(),
  ) {
    const records = await this.records(tx);
    const own = records.find((entry) => entry.uri.toString() === this.owner.toString());
    if (release && own) {
      own.active = false;
      await this.writeOwner(tx, { ...own.owner, released: true });
    }
    let before = await read(this.user);
    const list = array(before, HOSTS_KEY);
    const plan = planRegistration(list, records, next, replace);
    if (plan.registration) {
      await this.waitForHostList(list);
      await this.exclude(tx, HOSTS_KEY);
      // The default profile stores both arrays in the same file. Rebase on the
      // sync edit, but only while the host array still matches our plan's input.
      before = await read(this.user);
      if (!same(array(before, HOSTS_KEY), list))
        throw new PiError("The Chat host list changed during setup. Try again.");
      if (!(await this.isExcluded(HOSTS_KEY)))
        throw new PiError("Settings Sync is no longer set to ignore the Chat host list.");
      await this.writeOwner(tx, ownership(plan.registration));
    }
    if (plan.remove.length || plan.append) {
      const allProfiles = vscode.workspace.getConfiguration().get<unknown[]>("workbench.settings.applyToAllProfiles");
      if (this.user.toString() !== this.app.toString() && allProfiles?.includes(HOSTS_KEY))
        throw new PiError(
          "Chat host settings are shared across profiles. Use the default profile or stop sharing this setting.",
        );
      // Append before removing: jsonc-parser mangles removing the last element and then appending.
      const changes: JsonChange[] = plan.append ? [[[HOSTS_KEY, -1], plan.append]] : [];
      for (const index of plan.remove.reverse()) changes.push([[HOSTS_KEY, index], undefined]);
      await writeArray(tx, this.user, before, HOSTS_KEY, plan.entries, changes);
    }
    for (const entry of records) {
      if (entry.active || (next && entry === own)) continue;
      await tx.check();
      await ifPresent(fs().delete(entry.uri, { useTrash: false }));
    }
    return plan;
  }

  /** `replace` names entries (by their `BlockingEntry.key`) the person agreed to remove to make room. */
  register(host: Host, signal: AbortSignal, replace: ReadonlySet<string> = new Set()) {
    return this.transaction(signal, async (tx) => {
      checkChat();
      const plan = await this.reconcile(tx, host, false, replace);
      await this.waitForHostList(plan.entries);
      this.nextSweep = tx.now() + 10_000;
      return plan.registration!;
    });
  }

  private waitForHostList(list: unknown[]) {
    return waitForConfig(
      () => same(vscode.workspace.getConfiguration().get(HOSTS_KEY), list),
      "Chat User Settings changed or are overridden by Remote Settings. Remove the override or retry setup.",
    );
  }

  async assertCurrent(host: Host) {
    checkChat();
    if (!(await this.isExcluded(HOSTS_KEY)))
      throw new PiError("Settings Sync is no longer ignoring the Chat host list. Run Pi: Restart Host.");
    const list = array(await read(this.user), HOSTS_KEY);
    const matches = list.filter((entry) => snapshot(entry) === snapshot(host));
    if (matches.length !== 1)
      throw new PiError("Pi's Chat entry changed or was copied. Check User Settings, then run Pi: Restart Host.");
    await this.waitForHostList(list);
  }

  private effectiveExclusion(key: string) {
    const effective = vscode.workspace.getConfiguration().get<unknown[]>(SYNC_KEY);
    return Array.isArray(effective) && excluded(effective, key);
  }

  async isExcluded(key: string) {
    return excluded(array(await read(this.app), SYNC_KEY), key) && this.effectiveExclusion(key);
  }

  renew(host: Host, signal: AbortSignal) {
    return this.transaction(signal, async (tx) => {
      await this.assertCurrent(host);
      const owner = readOwner(await read(this.owner));
      if (owner.released || owner.hash !== snapshot(host))
        throw new PiError("Pi lost its claim on the Chat entry. Run Pi: Restart Host.");
      await this.writeOwner(tx, owner);
      if (tx.now() >= this.nextSweep) {
        this.nextSweep = tx.now() + 10_000;
        await this.reconcile(tx);
      }
    });
  }

  remove() {
    return this.transaction(
      AbortSignal.timeout(10_000),
      async (tx) => (await this.reconcile(tx, undefined, true)).preserved,
    );
  }
}
