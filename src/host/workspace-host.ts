import { randomBytes } from "node:crypto";
import { readdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { isRecord, PiError, PortInUse, sha256, validPort, validToken } from "#/common";
import { type CredentialSource } from "#/host/credentials/source";
import { ifExists, readJson, writeFileAtomic } from "#/host/files";
import { holdLock, isLocked, withLock } from "#/host/locks";
import { startHost } from "#/host/process";
import { type Runtime } from "#/host/runtime";

const BUSY = "Pi is still stopping in this workspace. Try again in a moment.";
const workspaces = (runtime: Runtime) => join(runtime.storage, "workspaces");
const directoryOf = (runtime: Runtime, identity: string) => join(workspaces(runtime), sha256(identity));

export interface StartOptions {
  node: string;
  preload: string;
  /** A Pi profile directory on this machine, or the credentials of the managed profile. */
  profile: string | CredentialSource;
  /** A port the person chose. Otherwise Pi reuses its last port if it's still free. */
  port?: number;
  remote?: boolean;
  signal: AbortSignal;
  /** Pi stopped without being asked to. */
  onFailure(error: PiError): void;
}

/**
 * The Pi of one VS Code workspace, which is a `.code-workspace` file or a single folder. Each has its own
 * host, connection token and chat history, kept under a hash of its URI.
 */
export class WorkspaceHost {
  static async open(runtime: Runtime, identity: string, folder: string) {
    const cwd = await realpath(folder).catch(() => {
      throw new PiError("Couldn't open Pi's project folder.");
    });
    return new WorkspaceHost(runtime, identity, cwd);
  }

  readonly directory: string;
  readonly history: string;

  private constructor(
    readonly runtime: Runtime,
    readonly identity: string,
    /** Where new chats start. */
    readonly cwd: string,
  ) {
    this.directory = directoryOf(runtime, identity);
    this.history = join(this.directory, "history");
  }

  /**
   * Starts the host and holds the workspace's lock until it stops. A reloading window starts Pi again before
   * its old extension host has stopped it, so it waits here instead of racing for the port.
   */
  async start(options: StartOptions) {
    const lock = await holdLock(this.directory, options.signal, BUSY);
    try {
      const signal = AbortSignal.any([options.signal, lock.lost]);
      const host = await this.runtime.withInstallation(signal, (signal) => this.launch(options, signal));
      let stopping: Promise<void> | undefined;
      const stop = () =>
        (stopping ??= (async () => {
          try {
            await host.stop();
          } finally {
            await lock.release();
          }
        })());
      const fail = (error: PiError) => {
        if (!stopping) options.onFailure(error);
      };
      const stopped = () => fail(new PiError("Pi stopped. Run Pi: Restart Host."));
      void host.exit.then(stopped);
      void host.broker?.closed.then(stopped);
      lock.lost.addEventListener("abort", () => fail(lock.lost.reason as PiError), { once: true });
      return { port: host.port, token: host.token, health: host.health, stop };
    } catch (error) {
      await lock.release();
      throw error;
    }
  }

  private async launch(options: StartOptions, signal: AbortSignal) {
    if (!(await this.runtime.installed())) throw new PiError("The runtime was removed. Run Pi: Set Up Chat.");
    // Tells a person which workspace this directory belongs to.
    await writeFileAtomic(join(this.directory, "workspace.json"), JSON.stringify({ uri: this.identity }));
    const connection = join(this.directory, "connection.json");
    const saved = await readJson(connection);
    const token = isRecord(saved) && validToken(saved.token) ? saved.token : randomBytes(32).toString("base64url");
    const previous = isRecord(saved) && validPort(saved.port) ? saved.port : 0;
    const [profileDirectory, credentials] =
      typeof options.profile === "string"
        ? [options.profile, undefined]
        : [this.runtime.managedProfile, options.profile];
    const launch = (port: number) =>
      startHost({
        node: options.node,
        cli: this.runtime.hostCli,
        preload: options.preload,
        cwd: this.cwd,
        stateDir: join(this.directory, "ahp"),
        history: this.history,
        profileDirectory,
        credentials,
        port,
        token,
        remote: options.remote,
        signal,
      });
    let host;
    try {
      host = await launch(options.port ?? previous);
    } catch (error) {
      // Something else may have taken the port Pi chose last time. A port the person chose stays put.
      if (options.port !== undefined || !previous || !(error instanceof PortInUse)) throw error;
      host = await launch(0);
    }
    try {
      // Chat knows the host by its address and token, so both outlast a restart.
      await writeFileAtomic(connection, JSON.stringify({ token, port: host.port }));
      signal.throwIfAborted();
      return { ...host, token };
    } catch (error) {
      await host.stop();
      throw error;
    }
  }
}

export type RunningHost = Awaited<ReturnType<WorkspaceHost["start"]>>;

/** The workspace's next setup gets a new address and token. Its chats stay. */
export async function forgetWorkspace(runtime: Runtime, identity: string, signal: AbortSignal) {
  const directory = directoryOf(runtime, identity);
  await withLock(directory, signal, BUSY, async () => {
    await rm(join(directory, "connection.json"), { force: true });
    await rm(join(directory, "ahp", "settings.json"), { force: true });
  });
}

/** Whether any workspace in this environment is running Pi, which may be from another version's runtime. */
export async function hostsRunning(runtime: Runtime) {
  for (const key of (await ifExists(readdir(workspaces(runtime)))) ?? [])
    if (/^[a-f0-9]{64}$/.test(key) && (await isLocked(join(workspaces(runtime), key)))) return true;
  return false;
}

/** Every workspace in this environment runs Pi from the same runtime, so none may be running to replace it. */
export async function assertRuntimeIdle(runtime: Runtime) {
  if (await hostsRunning(runtime))
    throw new PiError("Close or disconnect the other Pi windows before changing the shared install.");
}
