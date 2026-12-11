import { realpathSync, renameSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";
import { BROKER_ENV, BROKER_FILE, serveBroker } from "#/host/broker";
import { remoteTransport, type Transport } from "#/host/remote-uris";

export { chatUsage } from "#/host/usage";

const remote = process.env.PI_VSCODE_REMOTE === "1";
let credentialsHooked = false;

async function startBroker() {
  const directory = process.env.PI_AHP_DIR;
  if (!directory || !isAbsolute(directory)) throw new Error("PI_AHP_DIR must be absolute");
  const broker = await serveBroker();
  const file = join(directory, BROKER_FILE);
  const temp = `${file}.${process.pid}`;
  writeFileSync(temp, JSON.stringify(broker.endpoint), { mode: 0o600 });
  renameSync(temp, file);
  return broker;
}

interface HostOptions {
  sessionStorage: object;
}
interface PiHost {
  host: { accept(transport: Transport): unknown };
}

const workspaceStorage = new WeakSet<object>();

/** Keeps this workspace's chats in its own history instead of the profile's shared session tree. */
export function workspaceSessions(
  catalogue: (root: string) => unknown,
  sessions: { create(cwd: string, directory: string, options: { id: string }): unknown },
) {
  const root = process.env.PI_VSCODE_HISTORY;
  if (!root || !isAbsolute(root)) throw new Error("PI_VSCODE_HISTORY must name this workspace's Pi history");
  const directory = join(root, "sessions");
  const storage = {
    catalogue: catalogue(root),
    createSessionManager: (cwd: string, id: string) => sessions.create(cwd, directory, { id }),
  };
  workspaceStorage.add(storage);
  return storage;
}

interface AuthOptions {
  signal?: AbortSignal;
}
interface CredentialStore {
  read(provider: string, options?: AuthOptions): Promise<unknown>;
  list(options?: AuthOptions): Promise<unknown>;
  modify(provider: string, fn: (current: unknown) => Promise<unknown>, options?: AuthOptions): Promise<unknown>;
  delete(provider: string, options?: AuthOptions): Promise<void>;
}
interface AuthStorageBackend {
  withLock(): never;
  withLockAsync<T>(
    fn: (current: string | undefined) => Promise<{ result: T; next?: string }>,
    options?: AuthOptions,
  ): Promise<T>;
}
interface AuthStorage {
  fromStorage(backend: AuthStorageBackend): CredentialStore;
  inMemory(data: object): CredentialStore;
}
interface ServiceOptions {
  agentDir?: string;
  modelRuntime?: unknown;
  modelRuntimeSignal?: AbortSignal;
}
interface PiSdk {
  getAgentDir(): string;
  createAgentSessionServices(options: ServiceOptions): Promise<unknown>;
  ModelRuntime: { create(options: object): Promise<unknown> };
}

/** Pi gets its credentials from VS Code through the broker, so it never reads or writes the profile's auth.json. */
export function managedServices(pi: PiSdk, AuthStorage: AuthStorage) {
  if (!broker) throw new Error("Pi's credential broker isn't running");
  credentialsHooked = true;
  const locked = AuthStorage.fromStorage({
    withLock() {
      throw new Error("Pi's credentials are only available asynchronously");
    },
    async withLockAsync(fn, options) {
      const held = await broker.lock(options?.signal);
      let settled = false;
      try {
        const { result, next } = await fn(held.text);
        settled = true;
        await held.commit(next);
        return result;
      } finally {
        if (!settled) await held.commit().catch(() => {});
      }
    },
  });
  const snapshot = async (options?: AuthOptions) => {
    const text = await broker.read(options?.signal);
    return AuthStorage.inMemory(text ? JSON.parse(text) : {});
  };
  const credentials: CredentialStore = {
    read: async (provider, options) => (await snapshot(options)).read(provider, options),
    list: async (options) => (await snapshot(options)).list(options),
    modify: (provider, fn, options) => locked.modify(provider, fn, options),
    delete: (provider, options) => locked.delete(provider, options),
  };
  return async (options: ServiceOptions = {}) => {
    const agentDir = resolve(options.agentDir ?? pi.getAgentDir());
    const modelRuntime =
      options.modelRuntime ??
      (await pi.ModelRuntime.create({
        credentials,
        modelsPath: join(agentDir, "models.json"),
        signal: options.modelRuntimeSignal,
      }));
    return pi.createAgentSessionServices({ ...options, modelRuntime });
  };
}

export async function wrapHost<T extends PiHost>(create: (options: HostOptions) => Promise<T>, options: HostOptions) {
  // If a pi-ahp update moves the code these hooks replace, refuse to start rather than use the shared history.
  if (!workspaceStorage.has(options.sessionStorage)) throw new Error("pi-ahp didn't use this workspace's Pi history");
  if (broker && !credentialsHooked) throw new Error("pi-ahp didn't use the extension's Pi credentials");
  const result = await create(options);
  if (remote) {
    const accept = result.host.accept.bind(result.host);
    result.host.accept = (transport) => accept(remoteTransport(transport));
  }
  return result;
}

async function initializeHost() {
  const cli = pathToFileURL(realpathSync(process.argv[1]!));
  const host = new URL("../host/pi-host.js", cli).href;
  const serve = new URL("../host/serve.js", cli).href;
  const models = new URL("../pi/models.js", cli).href;
  const services = new URL("../pi/services.js", cli).href;
  const sessionCatalogue = new URL("../pi/session-catalogue.js", cli).href;
  const output = new URL("../pi/pi-output.js", cli).href;
  const outputConsumers = new Set(["event-mapper.js", "history.js"].map((name) => new URL(name, output).href));
  const wire = JSON.stringify(import.meta.url);
  const broker = process.env[BROKER_ENV] === "1" ? await startBroker() : undefined;

  // Swaps a few of pi-ahp's modules for wrappers, so the pinned package can stay unpatched.
  registerHooks({
    resolve(specifier, context, nextResolve) {
      let source: string;
      if (context.parentURL === serve && specifier === "./pi-host.js") {
        source = `import { createPiHost as original } from ${JSON.stringify(host)};
import { wrapHost } from ${wire};
export const createPiHost = (options) => wrapHost(original, options);`;
      } else if (context.parentURL === serve && specifier === "../pi/session-storage.js") {
        const pi = nextResolve("@earendil-works/pi-coding-agent", { ...context, parentURL: sessionCatalogue }).url;
        source = `import { PiSessionCatalogue } from ${JSON.stringify(sessionCatalogue)};
import { SessionManager } from ${JSON.stringify(pi)};
import { workspaceSessions } from ${wire};
export const createDefaultPiSessionStorage = (metadata) =>
  workspaceSessions((root) => new PiSessionCatalogue(root, metadata), SessionManager);`;
      } else if (broker && context.parentURL === services && specifier === "@earendil-works/pi-coding-agent") {
        const pi = nextResolve(specifier, context).url;
        source = `import * as pi from ${JSON.stringify(pi)};
import { AuthStorage } from ${JSON.stringify(new URL("./core/auth-storage.js", pi).href)};
import { managedServices } from ${wire};
export * from ${JSON.stringify(pi)};
export const createAgentSessionServices = managedServices(pi, AuthStorage);`;
      } else if (context.parentURL === host && specifier === "../pi/models.js") {
        source = `import { buildAgentInfo as original } from ${JSON.stringify(models)};
export * from ${JSON.stringify(models)};
export const buildAgentInfo = (...args) => ({ ...original(...args), displayName: "Pi",
  description: "Delegate tasks to Pi with eliasbenb/pi-vscode-agent." });`;
      } else if (specifier === "./pi-output.js" && context.parentURL && outputConsumers.has(context.parentURL)) {
        source = `import { usageOf as original } from ${JSON.stringify(output)};
import { chatUsage } from ${wire};
export * from ${JSON.stringify(output)};
export const usageOf = (message) => chatUsage(original(message), message);`;
      } else return nextResolve(specifier, context);
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    },
  });

  // The extension host that started Pi holds its stdin. When that host goes away, so does Pi.
  process.stderr.on("error", () => {});
  process.stdin.resume();
  process.stdin.on("end", () => {
    if (!process.emit("SIGTERM")) process.exit(0);
    setTimeout(() => process.exit(1), 3500).unref();
  });
  return broker;
}

// Node also loads --import preloads in worker threads.
const broker = isMainThread ? await initializeHost() : undefined;
