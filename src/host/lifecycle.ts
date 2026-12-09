/**
 * One run of Pi in a window. Closing it cancels the steps in flight, waits for them, then takes the host out of
 * Chat and stops it. Don't run dialogs in it: closing can't cancel those.
 */
export class HostLifecycle {
  private readonly abort = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();
  private closing?: Promise<void>;
  host?: { stop(): Promise<void> };
  registration?: { dispose(): unknown };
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

  close() {
    this.abort.abort();
    return (this.closing ??= (async () => {
      await Promise.allSettled(this.pending);
      try {
        this.registration?.dispose();
      } finally {
        await this.host?.stop();
      }
    })());
  }
}
