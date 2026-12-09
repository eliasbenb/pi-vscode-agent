import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { isRecord } from "#/common";

/** Resolves to undefined instead of rejecting when the file doesn't exist. */
export async function ifExists<T>(pending: Promise<T>) {
  try {
    return await pending;
  } catch (error) {
    if (!isRecord(error) || error.code !== "ENOENT") throw error;
  }
}

/** A JSON file's value, or undefined if it's missing or unreadable. */
export async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** Readers never see a half-written file. Only the owner can read it, since these files hold tokens. */
export async function writeFileAtomic(path: string, text: string) {
  const temp = `${path}.${randomUUID()}`;
  try {
    await writeFile(temp, text, { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}
