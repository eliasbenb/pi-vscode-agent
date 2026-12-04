import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import * as vscode from "vscode";
import { PiError } from "#/common";

// These timestamps belong to the desktop filesystem, not the (possibly SSH) extension host.
export const DESKTOP_TTL = 30_000;
export interface DesktopTransaction {
  check(): Promise<void>;
  assertHeld(): Promise<void>;
  now(): number;
}

export const child = (uri: vscode.Uri, ...parts: string[]) => vscode.Uri.joinPath(uri, ...parts);

export async function ifPresent<T>(work: PromiseLike<T>) {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof vscode.FileSystemError) || error.code !== "FileNotFound") throw error;
  }
}

export async function withDesktopLock<T>(
  root: vscode.Uri,
  signal: AbortSignal,
  work: (tx: DesktopTransaction) => Promise<T>,
) {
  const fs = vscode.workspace.fs;
  const id = `claim-${randomUUID()}`;
  const lock = child(root, "settings.lock");
  const staging = child(root, id);
  const candidate = child(staging, id);
  const own = child(lock, id);
  const remove = (uri: vscode.Uri) => ifPresent(fs.delete(uri, { recursive: false, useTrash: false }));
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(DESKTOP_TTL + 5000)]);
  signal.throwIfAborted();
  await fs.createDirectory(staging);
  let acquired = false;
  try {
    while (!acquired) {
      if (signal.aborted) signal.throwIfAborted();
      if (deadline.aborted) throw new PiError("Another window is changing User Settings. Try again in a moment.");
      await fs.writeFile(candidate, new Uint8Array());
      const { mtime } = await fs.stat(candidate);
      const sampled = performance.now();
      try {
        // A populated directory can't replace another nonempty claim directory.
        await fs.rename(staging, lock, { overwrite: false });
        acquired = true;
      } catch (error) {
        const entries = await ifPresent(fs.readDirectory(lock));
        if (entries) {
          for (const [name] of entries) {
            if (!/^claim-[a-f0-9-]+$/.test(name)) continue;
            const marker = child(lock, name);
            const stat = await ifPresent(fs.stat(marker));
            if (stat && mtime - stat.mtime >= DESKTOP_TTL) await remove(marker);
          }
          // Non-recursive deletion cannot remove a newly acquired competing claim.
          await remove(lock).catch(() => {});
        } else if (error instanceof vscode.FileSystemError && error.code === "NoPermissions") throw error;
        await delay(150, undefined, { signal });
      }
      if (acquired) {
        const now = () => mtime + performance.now() - sampled;
        const assertHeld = async () => {
          if (!(await ifPresent(fs.stat(own))) || now() - mtime >= DESKTOP_TTL)
            throw new PiError("Pi couldn't finish the User Settings change. Check the host list and try again.");
        };
        const check = () => {
          signal.throwIfAborted();
          return assertHeld();
        };
        await check();
        return await work({ now, check, assertHeld });
      }
    }
    throw new Error("Unreachable lock state");
  } finally {
    if (acquired) {
      await remove(own).catch(() => {});
      await remove(lock).catch(() => {});
    } else {
      await fs.delete(staging, { recursive: true, useTrash: false }).then(undefined, () => {});
    }
  }
}
