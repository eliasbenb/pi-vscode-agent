import { lstat, mkdir, mkdtemp, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isRecord, PiError } from "#/common";
import { ifExists, readJson, writeFileAtomic } from "#/host/files";
import { withLock } from "#/host/locks";
import { PROFILE_CONFIG_FILES } from "#/host/profile";

const HOST_STATE = new Set([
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
  "trust.json",
]);

/** Portable paths use slash separators and exclude host state, dependencies, and known credentials. */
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
        part !== "node_modules" &&
        !/^(?:auth|oauth|mcp-auth)\.json(?:\.|$)/.test(part),
    )
  );
}

export interface ProfileEntry {
  path: string;
  contents: Uint8Array;
}

type ProfileSource = (signal: AbortSignal) => AsyncIterable<ProfileEntry>;

/** A desktop tree can contain names that alias one another on a different filesystem. */
function claimPath(path: string, paths: Map<string, string>) {
  let prefix = "";
  for (const part of path.split("/")) {
    prefix = prefix ? `${prefix}/${part}` : part;
    const key = prefix.normalize("NFC").toLowerCase();
    const other = paths.get(key);
    if (other && other !== prefix)
      throw new PiError(`Pi profile paths '${other}' and '${prefix}' conflict when shared across filesystems.`);
    paths.set(key, prefix);
  }
}

/** Read the whole source before changing the host copy. A failed desktop read must not prune working files. */
async function stageProfile(directory: string, source: ProfileSource, signal: AbortSignal) {
  const paths = new Map<string, string>();
  const files = new Set<string>();
  for await (const { path, contents } of source(signal)) {
    signal.throwIfAborted();
    if (!isPortableProfilePath(path)) continue;
    claimPath(path, paths);
    const file = join(directory, path);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, contents, { mode: 0o600 });
    files.add(path);
  }
  return files;
}

/** Resolve parents without walking into symlinks or overwriting host-only files. */
async function target(directory: string, path: string, createParents: boolean) {
  let parent = directory;
  for (const part of path.split("/").slice(0, -1)) {
    parent = join(parent, part);
    const info = await ifExists(lstat(parent));
    if (info?.isDirectory()) continue;
    if (!createParents) return undefined;
    if (info) throw new PiError(`Can't copy the managed profile file ${path}: a parent is not a directory.`);
    await mkdir(parent, { mode: 0o700 });
  }
  return join(directory, path);
}

function isDirectoryNotEmpty(error: unknown) {
  return isRecord(error) && (error.code === "ENOTEMPTY" || error.code === "EEXIST");
}

async function removeFile(directory: string, path: string) {
  const file = await target(directory, path, false);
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

async function publishFile(directory: string, stage: string, path: string) {
  const file = (await target(directory, path, true))!;
  if ((await ifExists(lstat(file)))?.isDirectory()) {
    try {
      await rmdir(file);
    } catch (error) {
      if (isDirectoryNotEmpty(error))
        throw new PiError(`Can't copy the managed profile file ${path}: a nonempty directory is in its place.`);
      throw error;
    }
  }
  await rename(join(stage, path), file);
}

async function reconcileProfile(
  directory: string,
  stage: string,
  manifest: string,
  next: Set<string>,
  signal: AbortSignal,
) {
  const root = await ifExists(lstat(directory));
  if (root && !root.isDirectory()) throw new PiError("The managed Pi profile on this host is not a directory.");
  if (!root) await mkdir(directory, { recursive: true, mode: 0o700 });
  const saved = await readJson(manifest);
  // Versions before tree sync owned only these two files.
  const previous = Array.isArray(saved)
    ? saved.filter((path): path is string => typeof path === "string" && isPortableProfilePath(path))
    : PROFILE_CONFIG_FILES;
  const copied = new Set(previous);
  try {
    for (const path of previous) {
      signal.throwIfAborted();
      if (next.has(path)) continue;
      await removeFile(directory, path);
      copied.delete(path);
    }
    for (const path of next) {
      signal.throwIfAborted();
      await publishFile(directory, stage, path);
      copied.add(path);
    }
  } finally {
    // A canceled or failed publish still needs to remember the files it installed.
    await writeFileAtomic(manifest, JSON.stringify([...copied]));
  }
  signal.throwIfAborted();
}

/** Refresh the host copy before launch, removing only files that a previous sync owned. */
export async function syncManagedProfile(directory: string, source: ProfileSource, signal: AbortSignal) {
  const state = `${directory}-sync`;
  await withLock(
    state,
    signal,
    "Another window is copying the Pi profile. Try restarting the host again.",
    async (held) => {
      const stage = await mkdtemp(join(state, "incoming-"));
      try {
        const files = await stageProfile(stage, source, held);
        held.throwIfAborted();
        await reconcileProfile(directory, stage, join(state, "files.json"), files, held);
      } finally {
        await rm(stage, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
}
