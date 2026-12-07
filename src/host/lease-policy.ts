export const LEASE_TTL = 30_000;
export const LEASE_HEARTBEAT = 4_000;
export const WINDOW_MARKER = /^window-[a-f0-9-]+$/;

/** Consecutive failed health checks before a window gives up on its host. */
export const HEALTH_FAILURES = 3;

/** A gap this long between two ticks means the machine was suspended or the process was frozen. */
const SUSPEND_GAP = 5_000;
/** Long enough for the window's next heartbeat (see {@link LEASE_HEARTBEAT}) to refresh its marker. */
const RESUME_GRACE = 15_000;

/**
 * Wraps a periodic liveness check so it stays quiet just after a suspend. Markers go stale while the
 * whole machine sleeps, and the host's timer can run before the window's heartbeat does on resume.
 * Returns whether the caller may judge the lease at this tick.
 */
export function suspendAware(now: () => number = Date.now) {
  let last = now();
  let quietUntil = 0;
  return () => {
    const current = now();
    if (current - last > SUSPEND_GAP) quietUntil = current + RESUME_GRACE;
    last = current;
    return current >= quietUntil;
  };
}

/** Counts consecutive failures; any success forgives the earlier ones. */
export class FailureStreak {
  private count = 0;

  constructor(private readonly limit = HEALTH_FAILURES) {}

  /** Records a failure and returns whether the limit was reached. */
  fail() {
    return ++this.count >= this.limit;
  }

  ok() {
    this.count = 0;
  }
}
