import { PiError } from "#/common";
import { startHost, type LaunchOptions, type RunningHost, type Runtime } from "#/host/runtime";

type Exit = Awaited<RunningHost["exit"]>;

/** Shutdown waits for resource changes, not VS Code dialogs that cannot be cancelled. */
export class HostLifecycle {
  private readonly abort = new AbortController();
  private release?: () => Promise<void>;
  private pending?: Promise<unknown>;
  private closing?: Promise<void>;
  private host?: RunningHost;
  private compromised = false;
  readonly signal = this.abort.signal;

  constructor(
    private readonly runtime: Pick<Runtime, "acquire" | "install">,
    private readonly unregister: () => Promise<void>,
    private readonly onFailure: (error: PiError) => void,
    private readonly launch = startHost,
  ) {}

  async acquire() {
    await this.track(async () => {
      this.release = await this.runtime.acquire(() => {
        this.compromised = true;
        const error = new PiError("Pi lost its environment lock. Close any competing Pi window and restart Pi.");
        this.abort.abort(error);
        this.onFailure(error);
      });
      this.signal.throwIfAborted();
    });
  }

  run<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.signal.throwIfAborted();
    if (!this.release) throw new PiError("Pi no longer owns the runtime lock. Restart Pi before trying again.");
    return this.track(work);
  }

  stopHost() {
    return this.run(() => this.stopChild());
  }

  install(node: string, cancellation: AbortSignal, beforeReplace: () => void) {
    return this.run((signal) =>
      this.runtime.install(node, AbortSignal.any([signal, cancellation]), async () => {
        beforeReplace();
        await this.stopChild();
      }),
    );
  }

  start(options: Omit<LaunchOptions, "signal">) {
    return this.run(async (signal) => {
      if (this.host) throw new Error("A Pi host is already running on this lease");
      const host = await this.launch({ ...options, signal });
      this.host = host;
      void host.exit.then((exit: Exit) => {
        if (this.host !== host || signal.aborted) return;
        const error = new PiError(
          `pi-ahp stopped unexpectedly (${exit.signal ?? exit.code ?? "unknown exit"}). Run Pi: Restart Host to start it again.`,
        );
        this.abort.abort(error);
        this.onFailure(error);
      });
      signal.throwIfAborted();
      return host;
    });
  }

  close(finalize?: () => Promise<void>) {
    return (this.closing ??= this.disposeResources(finalize));
  }

  private track<T>(work: (signal: AbortSignal) => Promise<T>) {
    this.signal.throwIfAborted();
    if (this.pending) throw new Error("Pi resource operations must be serialized");
    const pending = Promise.resolve().then(() => {
      this.signal.throwIfAborted();
      return work(this.signal);
    });
    this.pending = pending;
    return pending.finally(() => {
      if (this.pending === pending) this.pending = undefined;
    });
  }

  private async stopChild() {
    const host = this.host;
    this.host = undefined; // Planned shutdown must not look like a process crash.
    await host?.stop();
  }

  private async disposeResources(finalize?: () => Promise<void>) {
    this.abort.abort();
    await this.pending?.catch(() => {});
    try {
      await this.stopChild();
    } finally {
      // If we lost the lock, the next owner handles registration cleanup.
      if (this.release) {
        try {
          if (!this.compromised) {
            await this.unregister();
            await finalize?.();
          }
        } finally {
          const release = this.release;
          this.release = undefined;
          await release().catch(() => {});
        }
      }
    }
  }
}
