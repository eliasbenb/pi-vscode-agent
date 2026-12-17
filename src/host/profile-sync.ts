import { lstat, mkdir, readdir, readFile, rm, rmdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord, PiError } from "#/common";
import { ifExists, readJson, writeFileAtomic } from "#/host/files";
import { tryWithFileLock, withLock } from "#/host/locks";

/** What Pi keeps for each host on its own: caches, installs, logs, trust decisions and chat history. */
const HOST_STATE = new Set([
  "bin",
  "cache",
  "crashes.json",
  "git",
  "mcp.log",
  "mcp.log.1",
  "models-store.json",
  "npm",
  "pi-debug.log",
  "sessions",
  "tmp",
  "tools",
  "trust.json",
]);

/** Where Pi keeps what a person configures, as Pi names it. A host shares these even before the desktop has them. */
export const SHARED_FILES = [
  "AGENTS.md",
  "APPEND_SYSTEM.md",
  "auth.json",
  "keybindings.json",
  "mcp-auth.json",
  "mcp.json",
  "models.json",
  "settings.json",
  "SYSTEM.md",
];
export const SHARED_FOLDERS = ["agents", "extensions", "prompts", "skills", "themes"];
const SHARED = new Set([...SHARED_FILES, ...SHARED_FOLDERS].map((name) => name.toLowerCase()));

/** The files Pi changes under a lock, and whether it locks the file's resolved path. */
const PI_LOCKED = new Map([
  ["auth.json", true],
  ["settings.json", false],
]);
/** A sync that keeps meeting Pi changing what it writes stops after this many passes, until its next trigger. */
const PASSES = 3;

const BASE = "base.json";
/**
 * Version 1 copied the desktop's files one way and listed them here, so a host's copies of them still match what
 * the desktop had then. The first two-way sync treats them as unchanged, and then removes the list.
 */
const MIRRORED = "files.json";

/** Portable paths use slash separators and exclude host state, dependencies, and repositories. */
export function isPortableProfilePath(path: string) {
  const parts = path.toLowerCase().split("/");
  return (
    !HOST_STATE.has(parts[0] ?? "") &&
    parts.every(
      (part) =>
        part &&
        !/[\\:<>"|?*]/.test(part) &&
        !part.includes("\0") &&
        !/[. ]$/.test(part) &&
        !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/.test(part) &&
        part !== ".git" &&
        part !== "node_modules",
    )
  );
}

/** Whether a change to `path` in a host's copy is shared with the desktop without it being there first. */
function isSharedProfilePath(path: string) {
  return isPortableProfilePath(path) && SHARED.has(path.split("/")[0]!.toLowerCase());
}

export type ProfileFiles = Map<string, Uint8Array>;

/** The profile on the person's computer, which every host's copy syncs with. */
export interface DesktopProfile {
  read(signal: AbortSignal): Promise<ProfileFiles>;
  write(path: string, contents: Uint8Array): Promise<void>;
  delete(path: string): Promise<void>;
}

const same = (left?: Uint8Array, right?: Uint8Array) =>
  left === right || (left !== undefined && right !== undefined && Buffer.from(left).equals(right));

function parseObject(contents: Uint8Array | undefined) {
  if (!contents) return {};
  try {
    const value: unknown = JSON.parse(Buffer.from(contents).toString("utf8"));
    if (isRecord(value)) return value;
  } catch {}
}

const own = (object: Record<string, unknown>, key: string) => (Object.hasOwn(object, key) ? object[key] : undefined);

/** Merges top-level keys, so one host's refreshed sign-in survives another's new setting. */
function mergeJson(desktop: Uint8Array, host: Uint8Array, base: Uint8Array | undefined) {
  const [mine, theirs, common] = [desktop, host, base].map(parseObject);
  if (!mine || !theirs || !common) return;
  const keys = new Set([...Object.keys(mine), ...Object.keys(theirs)]);
  const merged = [...keys].flatMap((key) => {
    const [d, h, b] = [mine, theirs, common].map((object) => own(object, key));
    const value = isDeepStrictEqual(h, b) ? d : isDeepStrictEqual(d, b) ? h : (d ?? h);
    return value === undefined ? [] : [[key, value] as const];
  });
  return Buffer.from(JSON.stringify(Object.fromEntries(merged), null, 2));
}

/** A change on one side wins. When both sides changed, the desktop wins, but an edit beats a deletion. */
function mergeFile(path: string, desktop?: Uint8Array, host?: Uint8Array, base?: Uint8Array) {
  if (same(desktop, host) || same(host, base)) return desktop;
  if (same(desktop, base)) return host;
  return (path.endsWith(".json") && desktop && host && mergeJson(desktop, host, base)) || (desktop ?? host);
}

/** A tree can't use one path as both a file and a folder, or names that alias on another filesystem. */
function checkTree(paths: Iterable<string>) {
  const files = new Set(paths);
  const claimed = new Map<string, string>();
  for (const path of files) {
    let prefix = "";
    for (const part of path.split("/")) {
      if (prefix && files.has(prefix))
        throw new PiError(`The Pi profile has both a file and a folder named '${prefix}'. Remove one of them.`);
      prefix = prefix ? `${prefix}/${part}` : part;
      const key = prefix.normalize("NFC").toLowerCase();
      const other = claimed.get(key);
      if (other && other !== prefix)
        throw new PiError(`Pi profile paths '${other}' and '${prefix}' conflict when shared across filesystems.`);
      claimed.set(key, prefix);
    }
  }
}

async function readBase(file: string): Promise<ProfileFiles | undefined> {
  const saved = await readJson(file);
  if (!isRecord(saved)) return;
  return new Map(
    Object.entries(saved).flatMap(([path, contents]) =>
      typeof contents === "string" && isPortableProfilePath(path) ? [[path, Buffer.from(contents, "base64")]] : [],
    ),
  );
}

async function readMirrored(file: string) {
  const listed = await readJson(file);
  return Array.isArray(listed)
    ? listed.filter((path): path is string => typeof path === "string" && isPortableProfilePath(path))
    : [];
}

function writeBase(file: string, files: ProfileFiles) {
  const encoded = [...files].map(([path, contents]) => [path, Buffer.from(contents).toString("base64")]);
  return writeFileAtomic(file, JSON.stringify(Object.fromEntries(encoded)));
}

/** The folders that contain `path`, such as `skills` and `skills/scout` for `skills/scout/SKILL.md`. */
function ancestors(path: string) {
  const parts = path.split("/");
  return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/"));
}

/**
 * Reads the host's copy of what it shares: Pi's own files, and those the desktop or the last sync had. Other
 * files, such as an extension's cache, stay on the host. Symbolic links aren't followed.
 */
async function readHost(directory: string, known: Set<string>, signal: AbortSignal) {
  const folders = new Set([...known].flatMap(ancestors));
  const files: ProfileFiles = new Map();
  async function walk(folder: string, prefix: string) {
    const entries = (await ifExists(readdir(folder, { withFileTypes: true }))) ?? [];
    for (const entry of entries) {
      signal.throwIfAborted();
      const path = `${prefix}${entry.name}`;
      const shared = isSharedProfilePath(path);
      if (entry.isDirectory() && (shared || folders.has(path))) await walk(join(folder, entry.name), `${path}/`);
      else if (entry.isFile() && (shared || known.has(path))) files.set(path, await readFile(join(folder, entry.name)));
    }
  }
  await walk(directory, "");
  return files;
}

/** Resolves `path` in `directory`, without following symbolic links or replacing host-only files in its way. */
async function hostPath(directory: string, path: string, createParents: boolean) {
  let parent = directory;
  for (const part of path.split("/").slice(0, -1)) {
    parent = join(parent, part);
    const info = await ifExists(lstat(parent));
    if (info?.isDirectory()) continue;
    if (!createParents) return undefined;
    if (info) throw new PiError(`Can't save the Pi profile file ${path}: a parent is not a directory.`);
    await mkdir(parent, { mode: 0o700 });
  }
  return join(directory, path);
}

function isDirectoryNotEmpty(error: unknown) {
  return isRecord(error) && (error.code === "ENOTEMPTY" || error.code === "EEXIST");
}

async function removeHostFile(directory: string, path: string) {
  const file = await hostPath(directory, path, false);
  if (!file) return;
  const info = await ifExists(lstat(file));
  if (!info || info.isDirectory()) return;
  await ifExists(unlink(file));
  for (let parent = dirname(file); parent !== directory; parent = dirname(parent)) {
    try {
      await ifExists(rmdir(parent));
    } catch (error) {
      if (isDirectoryNotEmpty(error)) return;
      throw error;
    }
  }
}

/** The host's copy of `path`, if it's a file. */
async function readHostFile(directory: string, path: string) {
  const file = await hostPath(directory, path, false);
  if (!file || !(await ifExists(lstat(file)))?.isFile()) return;
  return ifExists(readFile(file));
}

async function writeHostFile(directory: string, path: string, contents: Uint8Array) {
  const file = (await hostPath(directory, path, true))!;
  if ((await ifExists(lstat(file)))?.isDirectory()) {
    try {
      await rmdir(file);
    } catch (error) {
      if (isDirectoryNotEmpty(error))
        throw new PiError(`Can't save the Pi profile file ${path}: a nonempty directory is in its place.`);
      throw error;
    }
  }
  await writeFileAtomic(file, contents);
}

/**
 * Changes the host's copy of `path` to `next`, or removes it, unless the copy no longer holds `expected` because Pi
 * changed it since the sync read it. Holds Pi's lock on the files Pi locks. Returns whether it made the change.
 */
async function updateHostFile(
  directory: string,
  path: string,
  expected: Uint8Array | undefined,
  next: Uint8Array | undefined,
) {
  const update = async () => {
    if (!same(await readHostFile(directory, path), expected)) return false;
    if (next) await writeHostFile(directory, path, next);
    else await removeHostFile(directory, path);
    return true;
  };
  const realpath = PI_LOCKED.get(path);
  if (realpath === undefined) return update();
  return (await tryWithFileLock(join(directory, path), realpath, update)) ?? false;
}

/** One pass of `syncProfile`. It isn't settled if Pi changed a host file that the pass meant to replace. */
async function syncPass(directory: string, state: string, desktop: DesktopProfile, signal: AbortSignal) {
  const remote = await desktop.read(signal);
  const saved = await readBase(join(state, BASE));
  const mirrored = saved ? [] : await readMirrored(join(state, MIRRORED));
  const known = new Set([...remote.keys(), ...(saved?.keys() ?? []), ...mirrored]);
  const host = await readHost(directory, known, signal);
  const lastShared =
    saved ?? new Map(mirrored.flatMap((path) => (host.has(path) ? [[path, host.get(path)!] as const] : [])));
  // A side with no files at all was removed or replaced as a whole. Refill it instead of deleting everywhere.
  const base: ProfileFiles = remote.size && host.size ? lastShared : new Map();
  const merged: ProfileFiles = new Map();
  for (const path of new Set([...known, ...host.keys()])) {
    const contents = mergeFile(path, remote.get(path), host.get(path), base.get(path));
    if (contents) merged.set(path, contents);
  }
  checkTree(merged.keys());
  const removed = (side: ProfileFiles) => [...side.keys()].filter((path) => !merged.has(path));
  const updated = (side: ProfileFiles) => [...merged].filter(([path, contents]) => !same(side.get(path), contents));
  for (const path of removed(remote)) await desktop.delete(path);
  for (const [path, contents] of updated(remote)) await desktop.write(path, contents);
  const changedByPi: string[] = [];
  for (const [path, next] of [...removed(host).map((path) => [path, undefined] as const), ...updated(host)]) {
    signal.throwIfAborted();
    if (!(await updateHostFile(directory, path, host.get(path), next))) changedByPi.push(path);
  }
  // What Pi changed keeps its previous base, so the next pass merges Pi's change with the desktop's.
  const common = new Map(merged);
  for (const path of changedByPi) {
    const previous = base.get(path);
    if (previous) common.set(path, previous);
    else common.delete(path);
  }
  await writeBase(join(state, BASE), common);
  await rm(join(state, MIRRORED), { force: true });
  return { merged, settled: changedByPi.length === 0 };
}

/**
 * Brings the desktop profile and the host's copy in `directory` up to date with each other, and returns what they
 * now share. It compares both with what they last had in common, so each side keeps the other's changes, and it
 * never replaces a host file that Pi changes while it runs.
 */
export async function syncProfile(directory: string, desktop: DesktopProfile, signal: AbortSignal) {
  const state = `${directory}-sync`;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return withLock(state, signal, "Another window is syncing the Pi profile. Try again in a moment.", async (held) => {
    for (let pass = 1; ; pass++) {
      const { merged, settled } = await syncPass(directory, state, desktop, held);
      if (settled || pass === PASSES) return merged;
    }
  });
}
