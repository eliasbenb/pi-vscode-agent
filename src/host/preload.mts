import { existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { PI_AGENT_NAME } from "#/ahp/protocol";
import { projectGuard, type Catalogue } from "#/host/guard";
import { LEASE_TTL, suspendAware, WINDOW_MARKER } from "#/host/lease-policy";

export { chatUsage } from "#/host/usage";

const cli = pathToFileURL(realpathSync(process.argv[1]!));
const host = new URL("../host/pi-host.js", cli).href;
const serve = new URL("../host/serve.js", cli).href;
const models = new URL("../pi/models.js", cli).href;
const sessionCatalogue = new URL("../pi/session-catalogue.js", cli).href;
const output = new URL("../pi/pi-output.js", cli).href;
const outputConsumers = new Set(["event-mapper.js", "history.js"].map((name) => new URL(name, output).href));
const wire = JSON.stringify(import.meta.url);
const lease = process.env.PI_VSCODE_LEASE;
const generation = process.env.PI_VSCODE_GENERATION;

function owns(directory: string) {
  try {
    return !!generation && readFileSync(join(directory, "generation"), "utf8") === generation;
  } catch {
    return false;
  }
}

function live(directory: string) {
  try {
    return (
      owns(directory) &&
      !existsSync(join(directory, "stop")) &&
      readdirSync(directory).some((name) => {
        if (!WINDOW_MARKER.test(name)) return false;
        try {
          return Date.now() - statSync(join(directory, name)).mtimeMs < LEASE_TTL;
        } catch {
          return false;
        }
      })
    );
  } catch {
    return false;
  }
}

const guard = projectGuard(
  process.cwd(),
  process.env.PI_VSCODE_REMOTE === "1",
  () => !lease || live(lease),
  process.env.PI_VSCODE_AUTHORITY || undefined,
);

type Transport = Parameters<typeof guard.wrap>[0];
interface HostOptions {
  sessionStorage: { catalogue: Catalogue };
}
interface PiHost {
  host: { accept(transport: Transport): unknown };
}

const workspaceStorage = new WeakSet<object>();

/** Replaces pi-ahp's profile-wide session tree, so the host only lists and resumes this workspace's chats. */
export function workspaceSessions(
  catalogue: (root: string) => Catalogue,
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

export async function wrapHost<T extends PiHost>(
  create: (options: HostOptions) => Promise<T>,
  options: HostOptions,
  storedDirectory: (file: string) => unknown,
) {
  // Never fall back to the profile-wide history if pi-ahp stops building its storage through the hook.
  if (!workspaceStorage.has(options.sessionStorage)) throw new Error("pi-ahp didn't use this workspace's Pi history");
  guard.scopeCatalogue(options.sessionStorage.catalogue, storedDirectory);
  const result = await create(options);
  const accept = result.host.accept.bind(result.host);
  result.host.accept = (transport) => accept(guard.wrap(transport));
  return result;
}

// Adapt imports in the pinned pi-ahp without patching node_modules or replacing its transport or agent loop.
registerHooks({
  resolve(specifier, context, nextResolve) {
    let source: string;
    if (context.parentURL === serve && specifier === "./pi-host.js") {
      const pi = nextResolve("@earendil-works/pi-coding-agent", { ...context, parentURL: host }).url;
      source = `import { createPiHost as original } from ${JSON.stringify(host)};
import { SessionManager } from ${JSON.stringify(pi)};
import { wrapHost } from ${wire};
export const createPiHost = (options) => wrapHost(original, options, (file) => SessionManager.open(file).getCwd());`;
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
export const buildAgentInfo = (...args) => ({ ...original(...args), displayName: ${JSON.stringify(PI_AGENT_NAME)},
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

function shutdown() {
  if (!process.emit("SIGTERM")) process.exit(0);
  setTimeout(() => process.exit(1), 3500).unref();
}

if (lease) {
  if (!live(lease)) process.exit(1);
  writeFileSync(join(lease, "pid"), String(process.pid), { mode: 0o600 });
  process.on("exit", () => {
    if (owns(lease)) {
      try {
        writeFileSync(join(lease, "closed"), "", { mode: 0o600 });
      } catch {
        /* The lease may already have been reaped. */
      }
    }
  });
  process.stderr.on("error", () => {});
  const mayJudge = suspendAware();
  const watch = setInterval(() => {
    // After a suspend, give the window's heartbeat time to refresh its marker before judging it stale.
    if (mayJudge() && (!live(lease) || !guard.alive())) {
      clearInterval(watch);
      shutdown();
    }
  }, 750);
  watch.unref();
} else {
  process.stdin.resume();
  process.stdin.on("end", shutdown);
}
