import { realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";
import { HOST_PROCESS_ENV, SDK_AUTH_INSTALLED, startCredentialBroker, usesManagedCredentials } from "#/host/bootstrap";
import { remoteTransport, type Transport } from "#/host/remote-uris";

export { chatUsage } from "#/host/usage";

const remote = process.env.PI_VSCODE_REMOTE === "1";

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

export async function wrapHost<T extends PiHost>(create: (options: HostOptions) => Promise<T>, options: HostOptions) {
  // If a pi-ahp update moves the code these hooks replace, refuse to start rather than use the shared history.
  if (!workspaceStorage.has(options.sessionStorage)) throw new Error("pi-ahp didn't use this workspace's Pi history");
  if (usesManagedCredentials() && !Reflect.get(globalThis, SDK_AUTH_INSTALLED))
    throw new Error("pi-ahp didn't use the extension's Pi credentials");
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
  const sessionCatalogue = new URL("../pi/session-catalogue.js", cli).href;
  const output = new URL("../pi/pi-output.js", cli).href;
  const outputConsumers = new Set(["event-mapper.js", "history.js"].map((name) => new URL(name, output).href));
  const wire = JSON.stringify(import.meta.url);
  process.env[HOST_PROCESS_ENV] = String(process.pid);
  if (usesManagedCredentials()) await startCredentialBroker(cli);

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
}

// Workers and forked processes can inherit the host preload but must not start a second host.
if (isMainThread && !process.env[HOST_PROCESS_ENV]) await initializeHost();
