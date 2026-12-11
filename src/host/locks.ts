import { mkdir } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { isRecord, PiError } from "#/common";

/** A lock whose holder stops refreshing it for this long, say because its extension host died, is free to take. */
const STALE = 30_000;

export interface HeldLock {
  /** Aborts if another process takes the lock over because this one stalled. */
  lost: AbortSignal;
  release(): Promise<void>;
}

/** Waits for `directory`'s lock, and holds it until released. `busy` is the error if the wait times out. */
export async function holdLock(directory: string, signal: AbortSignal, busy: string): Promise<HeldLock> {
  const [{ default: lockfile }] = await Promise.all([
    import("proper-lockfile"),
    mkdir(directory, { recursive: true, mode: 0o700 }),
  ]);
  const lost = new AbortController();
  const wait = AbortSignal.any([signal, AbortSignal.timeout(STALE + 5000)]);
  for (;;) {
    signal.throwIfAborted();
    if (wait.aborted) throw new PiError(busy);
    try {
      const release = await lockfile.lock(directory, {
        stale: STALE,
        onCompromised: () => lost.abort(new PiError("Pi lost a storage lock. Run Pi: Restart Host.")),
      });
      let released: Promise<void> | undefined;
      return { lost: lost.signal, release: () => (released ??= release().catch(() => {})) };
    } catch (error) {
      if (!isRecord(error) || error.code !== "ELOCKED") throw error;
      await setTimeout(150, undefined, { signal }).catch(() => signal.throwIfAborted());
    }
  }
}

export async function withLock<T>(
  directory: string,
  signal: AbortSignal,
  busy: string,
  work: (signal: AbortSignal) => Promise<T>,
) {
  const lock = await holdLock(directory, signal, busy);
  try {
    const held = AbortSignal.any([signal, lock.lost]);
    held.throwIfAborted();
    return await work(held);
  } finally {
    await lock.release();
  }
}

export async function isLocked(directory: string) {
  const { default: lockfile } = await import("proper-lockfile");
  return lockfile.check(directory, { stale: STALE }).catch(() => false);
}
