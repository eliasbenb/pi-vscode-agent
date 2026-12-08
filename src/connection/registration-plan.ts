import { createHash } from "node:crypto";
import { isRecord, PiError } from "#/common";
import { endpointKey, type Host } from "#/connection/registration";

export interface RegistrationOwner {
  name: string;
  hash: string;
  tokenHash: string;
  released?: boolean;
}

/** A Chat host entry in the way, which the person can choose to replace. */
export interface BlockingEntry {
  name: string;
  address: string;
  key: string;
}

/** Entries that block registration but belong to no running Pi window, so they're the person's to replace. */
export class RegistrationConflict extends PiError {
  constructor(readonly entries: readonly BlockingEntry[]) {
    super(
      `User Settings already has a Chat host entry at Pi's address or using its token: ${entries
        .map(({ name, address }) => `"${name}" (${address})`)
        .join(", ")}.`,
    );
  }
}

export function fingerprint(value: string | readonly string[]) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function snapshot(entry: unknown) {
  if (!isHost(entry) || Object.keys(entry).length !== 3) return;
  return fingerprint([entry.name, entry.address, entry.connectionToken]);
}

function isHost(entry: unknown): entry is Host {
  return (
    isRecord(entry) &&
    typeof entry.name === "string" &&
    typeof entry.address === "string" &&
    typeof entry.connectionToken === "string"
  );
}

export function ownership(host: Host): RegistrationOwner {
  return { name: host.name, hash: snapshot(host)!, tokenHash: fingerprint(host.connectionToken) };
}

export function readOwner(text: string): RegistrationOwner {
  try {
    const value: unknown = JSON.parse(text);
    const hex = /^[a-f0-9]{64}$/;
    if (
      isRecord(value) &&
      typeof value.name === "string" &&
      typeof value.hash === "string" &&
      hex.test(value.hash) &&
      typeof value.tokenHash === "string" &&
      hex.test(value.tokenHash) &&
      (value.released === undefined || typeof value.released === "boolean")
    ) {
      return { name: value.name, hash: value.hash, tokenHash: value.tokenHash, released: value.released === true };
    }
  } catch {
    /* Corrupt ownership isn't permission to change User Settings. */
  }
  throw new PiError("Pi's desktop registration journal is unreadable. No entries were changed.");
}

const label = (name: string) => name.trim().normalize().toLowerCase();

const entryKey = (entry: unknown) => fingerprint(JSON.stringify(entry));
const describe = (entry: unknown, key: string): BlockingEntry => ({
  name: isRecord(entry) && typeof entry.name === "string" && entry.name.trim() ? entry.name : "(unnamed)",
  address: isRecord(entry) && typeof entry.address === "string" ? entry.address : "(no address)",
  key,
});

function planHost(
  list: unknown[],
  live: ReadonlySet<string>,
  requested: Host,
  replace: ReadonlySet<string>,
): { registration: Host; append?: Host; replaced: unknown[] } {
  const taken = new Set<string>();
  let join: Host | undefined;
  const blocking: unknown[] = [];
  let owned = false;
  const endpoint = endpointKey(requested.address);
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    if (typeof entry.name === "string") taken.add(label(entry.name));
    if (
      isHost(entry) &&
      entry.address === requested.address &&
      entry.connectionToken === requested.connectionToken &&
      live.has(snapshot(entry) ?? "")
    ) {
      if (join) throw new PiError("Duplicate Pi entries exist in User Settings. Remove the duplicate and retry.");
      join = { ...requested, name: entry.name };
    } else if (
      entry.connectionToken === requested.connectionToken ||
      (typeof entry.address === "string" && endpointKey(entry.address) === endpoint)
    ) {
      blocking.push(entry);
      // A running Pi window owns this one. It isn't the person's to replace.
      if (live.has(snapshot(entry) ?? "")) owned = true;
    }
  }
  const unresolved = blocking.filter((entry) => !replace.has(entryKey(entry)));
  if (owned && unresolved.length)
    throw new PiError(
      "Another host uses this Pi connection token or address. Review the Chat host list and forwarded ports.",
    );
  if (unresolved.length) throw new RegistrationConflict(unresolved.map((entry) => describe(entry, entryKey(entry))));
  const replaced = blocking;
  if (join) return { registration: join, replaced };
  let name = requested.name;
  for (let i = 2; taken.has(label(name)); i++) name = `${requested.name} (${i})`;
  const registration = { ...requested, name };
  return { registration, append: registration, replaced };
}

/** An exact snapshot plus a journal grants ownership. Names, ports and tokens alone do not. */
export function planRegistration(
  current: readonly unknown[],
  owners: readonly { owner: RegistrationOwner; active: boolean }[],
  requested?: Host,
  replace: ReadonlySet<string> = new Set(),
) {
  const live = new Set(owners.filter((record) => record.active).map(({ owner }) => owner.hash));
  const stale = owners.filter((record) => !record.active && !live.has(record.owner.hash)).map(({ owner }) => owner);
  const expired = new Set(stale.map(({ hash }) => hash));
  const counts = new Map<string, number>();
  const hashes = current.map(snapshot);
  for (const hash of hashes) if (hash && expired.has(hash)) counts.set(hash, (counts.get(hash) ?? 0) + 1);
  const remove: number[] = [];
  const kept: number[] = [];
  current.forEach((_, index) => {
    // If someone copied an exact entry, we can't tell the original from the copy.
    if (counts.get(hashes[index] ?? "") !== 1) kept.push(index);
    else remove.push(index);
  });
  let entries = kept.map((index) => current[index]);
  const preserved = stale.some((owner) =>
    entries.some(
      (entry) =>
        isRecord(entry) &&
        (entry.name === owner.name ||
          (typeof entry.connectionToken === "string" && fingerprint(entry.connectionToken) === owner.tokenHash)) &&
        !live.has(snapshot(entry) ?? ""),
    ),
  );
  const { registration, append, replaced } = requested
    ? planHost(entries, live, requested, replace)
    : { registration: undefined, append: undefined, replaced: [] };
  if (replaced.length) {
    // Only entries the person agreed to replace go, never a running window's.
    const gone = new Set(replaced);
    for (const index of kept) if (gone.has(current[index])) remove.push(index);
    entries = entries.filter((entry) => !gone.has(entry));
  }
  if (append) entries.push(append);
  return { entries, registration, append, remove: remove.sort((a, b) => a - b), preserved };
}
