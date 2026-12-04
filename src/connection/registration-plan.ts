import { createHash } from "node:crypto";
import { isRecord, PiError } from "#/common";
import { endpointKey, type Host } from "#/connection/registration";

export interface RegistrationOwner {
  name: string;
  hash: string;
  tokenHash: string;
  released?: boolean;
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

function planHost(list: unknown[], live: ReadonlySet<string>, requested: Host): { registration: Host; append?: Host } {
  const taken = new Set<string>();
  let join: Host | undefined;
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
      throw new PiError(
        "Another host uses this Pi connection token or address. Review the Chat host list and forwarded ports.",
      );
    }
  }
  if (join) return { registration: join };
  let name = requested.name;
  for (let i = 2; taken.has(label(name)); i++) name = `${requested.name} (${i})`;
  const registration = { ...requested, name };
  return { registration, append: registration };
}

/** An exact snapshot plus a journal grants ownership. Names, ports and tokens alone do not. */
export function planRegistration(
  current: readonly unknown[],
  owners: readonly { owner: RegistrationOwner; active: boolean }[],
  requested?: Host,
) {
  const live = new Set(owners.filter((record) => record.active).map(({ owner }) => owner.hash));
  const stale = owners.filter((record) => !record.active && !live.has(record.owner.hash)).map(({ owner }) => owner);
  const expired = new Set(stale.map(({ hash }) => hash));
  const counts = new Map<string, number>();
  const hashes = current.map(snapshot);
  for (const hash of hashes) if (hash && expired.has(hash)) counts.set(hash, (counts.get(hash) ?? 0) + 1);
  const remove: number[] = [];
  const entries = current.filter((_, index) => {
    // If someone copied an exact entry, we can't tell the original from the copy.
    if (counts.get(hashes[index] ?? "") !== 1) return true;
    remove.push(index);
    return false;
  });
  const preserved = stale.some((owner) =>
    entries.some(
      (entry) =>
        isRecord(entry) &&
        (entry.name === owner.name ||
          (typeof entry.connectionToken === "string" && fingerprint(entry.connectionToken) === owner.tokenHash)) &&
        !live.has(snapshot(entry) ?? ""),
    ),
  );
  const { registration, append } = requested
    ? planHost(entries, live, requested)
    : { registration: undefined, append: undefined };
  if (append) entries.push(append);
  return { entries, registration, append, remove, preserved };
}
