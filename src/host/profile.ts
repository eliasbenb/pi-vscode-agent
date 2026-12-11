import { mkdir, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { PiError } from "#/common";
import { writeFileAtomic } from "#/host/files";

export const PROFILE_CONFIG_FILES = ["settings.json", "models.json"] as const;
export type ProfileConfigFile = (typeof PROFILE_CONFIG_FILES)[number];
export type ProfileConfig = Partial<Record<ProfileConfigFile, string>>;

/** The Pi profile `piAgent.profileDirectory` names, or undefined for the managed profile. */
export function parseProfileDirectory(configured: string | undefined) {
  const directory = configured?.trim();
  if (!directory) return;
  if (!isAbsolute(directory))
    throw new PiError("Use an absolute path for piAgent.profileDirectory, or clear it to use the managed profile.");
  return directory;
}

/** Writes settings and models for a temporary sign-in profile. */
export async function writeProfileConfig(directory: string, files: ProfileConfig) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const name of PROFILE_CONFIG_FILES) {
    const path = join(directory, name);
    const text = files[name];
    if (text === undefined) await rm(path, { force: true });
    else await writeFileAtomic(path, text);
  }
}
