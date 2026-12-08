import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, realpath, rename, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { probe } from "#/ahp/client";
import { fileUriKey, isRecord, pathKey, PiError, PortInUse, validPort, validToken } from "#/common";
import { connectBroker, readBrokerEndpoint, type CredentialSource } from "#/host/broker";
import { isLeaseHost } from "#/host/identity";
import { FailureStreak, LEASE_HEARTBEAT, LEASE_TTL, WINDOW_MARKER } from "#/host/lease-policy";
import { withLock } from "#/host/locks";
import { startHost } from "#/host/process";
import { type Runtime } from "#/host/runtime";

const projects = (storage: string) => join(storage, "projects");

async function absent<T>(pending: Promise<T>) {
  try {
    return await pending;
  } catch (error) {
    if (!isRecord(error) || error.code !== "ENOENT") throw error;
  }
}

async function json(path: string): Promise<unknown> {
  const text = await absent(readFile(path, "utf8"));
  return text === undefined ? undefined : JSON.parse(text);
}

async function save(path: string, value: object) {
  const temp = `${path}.${randomUUID()}`;
  try {
    await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

async function hasMembers(directory: string) {
  for (const name of (await absent(readdir(directory))) ?? []) {
    if (!WINDOW_MARKER.test(name)) continue;
    const info = await absent(stat(join(directory, name)));
    if (info && Date.now() - info.mtimeMs < LEASE_TTL) return true;
  }
  return false;
}

async function running(directory: string) {
  const pid = Number(await absent(readFile(join(directory, "pid"), "utf8")));
  if (!(Number.isSafeInteger(pid) && pid > 0) || (await absent(stat(join(directory, "closed"))))) return false;
  try {
    process.kill(pid, 0); // Observe only; never signal a PID read from disk.
  } catch (error) {
    // Another user's process can't be ours.
    if (isRecord(error) && (error.code === "ESRCH" || error.code === "EPERM")) return false;
    throw error;
  }
  // The PID file outlives its process, so make sure the live PID is still this lease's host.
  const generation = await absent(readFile(join(directory, "generation"), "utf8"));
  return generation === undefined || (await isLeaseHost(pid, generation));
}

export async function assertRuntimeIdle(storage: string, signal: AbortSignal) {
  for (const id of (await absent(readdir(projects(storage)))) ?? []) {
    if (!/^[a-f0-9]{64}$/.test(id)) continue;
    const project = join(projects(storage), id);
    await withLock(project, signal, async (signal) => {
      const directory = join(project, "live");
      if (await hasMembers(directory))
        throw new PiError("Close or disconnect the other Pi windows before changing the shared install.");
      await retire(directory, signal);
    });
  }
}

async function retire(directory: string, signal: AbortSignal) {
  if (!(await absent(stat(directory)))) return;
  signal.throwIfAborted();
  await writeFile(join(directory, "stop"), "", { mode: 0o600 });
  const deadline = Date.now() + 8000;
  while (await running(directory)) {
    if (Date.now() >= deadline) throw new PiError("Pi is still shutting down. Try again in a moment.");
    await delay(150, undefined, { signal });
  }
  signal.throwIfAborted();
  await rm(directory, { recursive: true, force: true });
}

interface Options {
  node: string;
  preload: string;
  /** A Pi profile on this machine. Without one, Pi uses the extension's managed profile and `credentials`. */
  profile?: string;
  credentials?: CredentialSource;
  port?: number;
  remote: boolean;
  /** The window's remote authority, so the host can read the window's `vscode-remote:` URIs. */
  authority?: string;
  signal: AbortSignal;
  onFailure(error: PiError): void;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** A folder as seen from one VS Code workspace, which gets its own host and chat history. */
export class Project {
  static async open(runtime: Runtime, cwd: string, workspaceStorage: string) {
    const root = await realpath(cwd).catch(() => {
      throw new PiError("Couldn't open Pi's project folder.");
    });
    const folderId = sha256(root);
    const storage = resolve(workspaceStorage);
    const id = sha256(JSON.stringify([pathKey(storage), root]));
    return new Project(runtime, root, id, folderId, join(storage, "pi-history", folderId));
  }

  private constructor(
    readonly runtime: Runtime,
    readonly cwd: string,
    readonly id: string,
    readonly folderId: string,
    readonly history: string,
  ) {}

  get directory() {
    return join(projects(this.runtime.storage), this.id);
  }

  async forget(signal: AbortSignal) {
    await withLock(this.directory, signal, (signal) =>
      this.disposeIfUnused(join(this.directory, "live"), signal, true),
    );
  }

  private async disposeIfUnused(directory: string, signal: AbortSignal, forget: boolean) {
    if (await hasMembers(directory)) return;
    await retire(directory, signal);
    if (forget) {
      await rm(join(this.directory, "connection.json"), { force: true });
      await rm(join(this.directory, "ahp", "settings.json"), { force: true });
    }
  }

  async connect(options: Options) {
    const directory = join(this.directory, "live");
    const member = join(directory, `window-${randomUUID()}`);
    const profile = options.profile ?? "";
    const credentials = options.profile ? undefined : options.credentials;
    if (!options.profile && !credentials) throw new Error("A managed profile needs a credential source");
    const lease = await this.runtime.withInstallation(options.signal, (guard) =>
      withLock(this.directory, guard, async (signal) => {
        if (!(await this.runtime.installed())) throw new PiError("The runtime was removed. Run Pi: Set Up Chat.");
        const identityPath = join(this.directory, "connection.json");
        const stored = await json(identityPath);
        const token =
          isRecord(stored) && validToken(stored.token) ? stored.token : randomBytes(32).toString("base64url");
        if (await hasMembers(directory)) {
          const existing = await json(join(directory, "host.json"));
          if (
            !isRecord(existing) ||
            !validPort(existing.port) ||
            !validToken(existing.token) ||
            existing.token !== token ||
            existing.profile !== profile ||
            existing.remote !== options.remote ||
            (options.port !== undefined && options.port !== existing.port)
          )
            throw new PiError("Another window is running Pi with different settings. Run Pi: Disconnect there first.");
          const port = existing.port;
          const health = await probe(port, token, signal);
          if (fileUriKey(health.defaultDirectory) !== pathKey(this.cwd))
            throw new PiError("The running Pi host is for a different folder.");
          let broker;
          if (credentials) {
            const endpoint = await readBrokerEndpoint(join(this.directory, "ahp"));
            if (!endpoint) throw new PiError("Pi's credential channel isn't available. Run Pi: Restart Host.");
            broker = await connectBroker(endpoint, credentials, signal);
          }
          try {
            signal.throwIfAborted();
            await writeFile(member, "", { flag: "wx", mode: 0o600 });
          } catch (error) {
            broker?.close();
            throw error;
          }
          return { port, token, health, broker, reused: true };
        }
        await retire(directory, signal);
        await mkdir(directory, { mode: 0o700 });
        await writeFile(member, "", { flag: "wx", mode: 0o600 });
        await writeFile(join(directory, "generation"), basename(member), { mode: 0o600 });
        let child: Awaited<ReturnType<typeof startHost>> | undefined;
        try {
          const priorPort = isRecord(stored) && validPort(stored.port) ? stored.port : 0;
          const launch = async (port: number) => {
            await Promise.all(["closed", "stop", "pid"].map((name) => rm(join(directory, name), { force: true })));
            return startHost({
              node: options.node,
              cli: this.runtime.hostCli,
              preload: options.preload,
              cwd: this.cwd,
              stateDir: join(this.directory, "ahp"),
              history: this.history,
              agentDirectory: options.profile ?? this.runtime.managedProfile,
              credentials,
              port,
              token,
              signal,
              lease: { directory, generation: basename(member) },
              remote: options.remote,
              authority: options.authority,
            });
          };
          const renew = setInterval(() => void utimes(member, new Date(), new Date()).catch(() => {}), LEASE_HEARTBEAT);
          try {
            try {
              child = await launch(options.port ?? priorPort);
            } catch (error) {
              if (options.port !== undefined || !priorPort || !(error instanceof PortInUse)) throw error;
              child = await launch(0);
            }
            signal.throwIfAborted();
            const { port, health, broker } = child;
            // Write reuse metadata only after the listener authenticated and reported this project.
            await save(identityPath, { token, port });
            await save(join(directory, "host.json"), { token, port, profile, remote: options.remote });
            child.detach();
            return { port, token, health, broker, reused: false };
          } finally {
            clearInterval(renew);
          }
        } catch (error) {
          child?.broker?.close();
          await child?.stop();
          await retire(directory, AbortSignal.timeout(10_000));
          throw error;
        }
      }),
    );

    let closed = false;
    let check: Promise<void> | undefined;
    // One slow or dropped probe (a busy host, a resume from sleep) isn't a dead host.
    const streak = new FailureStreak();
    const timer = setInterval(() => {
      if (check || closed) return;
      check = (async () => {
        await utimes(member, new Date(), new Date());
        const health = await probe(lease.port, lease.token, options.signal);
        if (fileUriKey(health.defaultDirectory) !== pathKey(this.cwd)) throw new Error("Project mismatch");
        streak.ok();
      })()
        .catch(() => {
          if (!closed && !options.signal.aborted && streak.fail())
            options.onFailure(new PiError("Pi disconnected. Run Pi: Restart Host."));
        })
        .finally(() => {
          check = undefined;
        });
    }, LEASE_HEARTBEAT);
    timer.unref();
    void lease.broker?.closed.then(() => {
      if (!closed && !options.signal.aborted) options.onFailure(new PiError("Pi disconnected. Run Pi: Restart Host."));
    });
    return {
      ...lease,
      release: async (forget = false) => {
        closed = true;
        clearInterval(timer);
        lease.broker?.close();
        await check;
        await withLock(this.directory, AbortSignal.timeout(12_000), async (signal) => {
          // If the lease expired and the directory was reused, this window's marker will not exist.
          if (!(await absent(stat(member)))) return;
          signal.throwIfAborted();
          await unlink(member);
          await this.disposeIfUnused(directory, signal, forget);
        });
      },
    };
  }
}

export type HostLease = Awaited<ReturnType<Project["connect"]>>;
