export const LEASE_TTL = 30_000;
export const LEASE_HEARTBEAT = 4_000;
export const WINDOW_MARKER = /^window-[a-f0-9-]+$/;

/** Consecutive failed health checks before a window gives up on its host. */
export const HEALTH_FAILURES = 3;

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
