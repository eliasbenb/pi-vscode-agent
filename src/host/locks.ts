import { mkdir } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import lockfile from "proper-lockfile";
import { isRecord, PiError } from "#/common";
import { LEASE_TTL } from "#/host/lease-policy";

export async function withLock<T>(directory: string, signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lost = new AbortController();
  const guarded = AbortSignal.any([signal, lost.signal]);
  const wait = AbortSignal.any([guarded, AbortSignal.timeout(LEASE_TTL + 5000)]);
  let release: () => Promise<void>;
  for (;;) {
    if (signal.aborted) signal.throwIfAborted();
    if (wait.aborted) throw new PiError("Another Pi window is using this install. Wait a moment and try again.");
    try {
      release = await lockfile.lock(directory, {
        stale: LEASE_TTL,
        onCompromised: () => lost.abort(new PiError("Pi lost a storage lock. Retry the operation.")),
      });
      break;
    } catch (error) {
      if (!isRecord(error) || error.code !== "ELOCKED") throw error;
      await setTimeout(150, undefined, { signal }).catch(() => signal.throwIfAborted());
    }
  }
  try {
    guarded.throwIfAborted();
    return await work(guarded);
  } finally {
    await release().catch(() => {});
  }
}
