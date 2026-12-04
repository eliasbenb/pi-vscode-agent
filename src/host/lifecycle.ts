import { type HostLease } from "#/host/project";

/** Shutdown waits for resource changes, never for dialogs that cannot be cancelled. */
export class HostLifecycle {
  private readonly abort = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();
  private closing?: Promise<void>;
  lease?: HostLease;
  unregister?: () => Promise<void>;
  readonly signal = this.abort.signal;

  run<T>(work: (signal: AbortSignal) => Promise<T>) {
    this.signal.throwIfAborted();
    const operation = Promise.resolve().then(() => {
      this.signal.throwIfAborted();
      return work(this.signal);
    });
    this.pending.add(operation);
    return operation.finally(() => this.pending.delete(operation));
  }

  close(forget = false) {
    this.abort.abort();
    return (this.closing ??= (async () => {
      await Promise.allSettled(this.pending);
      try {
        // Stop serving early if this is the final project window, even if Settings are blocked.
        await this.lease?.release(forget);
      } finally {
        await this.unregister?.();
      }
    })());
  }
}
