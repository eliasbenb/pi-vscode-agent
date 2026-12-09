import { mkdir, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { PiError } from "#/common";
import { writeFileAtomic } from "#/host/files";

export const PROFILE_FILES = ["settings.json", "models.json"] as const;
export type ProfileFiles = Partial<Record<(typeof PROFILE_FILES)[number], string>>;

/** The Pi profile `piAgent.profileDirectory` names, or undefined for the managed profile. */
export function parseProfileDirectory(configured: string | undefined) {
  const directory = configured?.trim();
  if (!directory) return;
  if (!isAbsolute(directory))
    throw new PiError("Use an absolute path for piAgent.profileDirectory, or clear it to use the managed profile.");
  return directory;
}

/** Copies the managed profile's files from the desktop to this machine, removing any the desktop doesn't have. */
export async function writeProfileFiles(directory: string, files: ProfileFiles) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const name of PROFILE_FILES) {
    const path = join(directory, name);
    const text = files[name];
    if (text === undefined) await rm(path, { force: true });
    else await writeFileAtomic(path, text);
  }
}
