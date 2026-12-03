import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import lockfile from "proper-lockfile";
import { probe } from "#/ahp/client";
import { fileUriKey, isRecord, LOOPBACK, pathKey, PiError, PortInUse, validPort, validToken } from "#/common";
import { AHP_VERSION, PI_VERSION } from "#/host/versions";

const AHP_PACKAGE = "pi-ahp";
const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const HOST_CLI = join("node_modules", AHP_PACKAGE, "dist", "bin", "cli.js");
const PI_CLI = join("node_modules", PI_PACKAGE, "dist", "bundle", "cli.js");
const runNode = promisify(execFile);

// Load provider metadata on the managed Node, without reading credentials or refreshing catalogs.
const LIST_LOGIN_PROVIDERS = `
import { ModelRuntime } from ${JSON.stringify(PI_PACKAGE)};
const runtime = await ModelRuntime.create({
  allowModelNetwork: false,
  refreshOnCreate: false,
  credentials: {
    read: async () => undefined,
    list: async () => [],
    modify: async () => { throw new Error('Discovery cannot write credentials'); },
    delete: async () => { throw new Error('Discovery cannot delete credentials'); },
  },
});
const providers = runtime.getProviders().map(({ id, name, auth }) => ({
  id, name, oauth: Boolean(auth?.oauth), apiKey: Boolean(auth?.apiKey?.login),
}));
console.log(JSON.stringify(providers.filter(({ oauth, apiKey }) => oauth || apiKey)));
`;

export interface LoginProvider {
  id: string;
  name: string;
  oauth: boolean;
  apiKey: boolean;
}

function runtimeEnv(node: string): NodeJS.ProcessEnv {
  const env = { ...process.env, NODE_OPTIONS: undefined, NODE_PATH: undefined } as NodeJS.ProcessEnv;
  const key =
    Object.keys(env).find((key) => (process.platform === "win32" ? key.toLowerCase() === "path" : key === "PATH")) ??
    "PATH";
  env[key] = [dirname(node), env[key]].filter(Boolean).join(delimiter);
  return env;
}

function pathEntries() {
  return (process.env.PATH ?? "")
    .split(delimiter)
    .map((path) => path.replace(/^"|"$/g, ""))
    .filter(isAbsolute);
}

export function selectAgentDirectory(configured: string | undefined, inherited = process.env.PI_CODING_AGENT_DIR) {
  const directory = configured?.trim();
  if (!directory) return inherited;
  if (!isAbsolute(directory))
    throw new PiError(
      "Set piAgent.agentDirectory to an absolute path on the machine running Pi, or clear it to use Pi's default profile.",
    );
  return directory;
}

function accessible(path: string, mode = constants.R_OK) {
  return access(path, mode).then(
    () => true,
    () => false,
  );
}

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}
function closed(child: ChildProcess): Promise<Exit> {
  return new Promise((done) => {
    // Abort emits `error` before the child and pipes have actually closed.
    child.on("error", () => {});
    child.once("close", (code, signal) => done({ code, signal }));
  });
}

export async function findNode(storage: string, signal?: AbortSignal) {
  const binary = process.platform === "win32" ? "node.exe" : "node";
  // Do not let cmd.exe or a project-relative PATH entry choose our runtime.
  for (const dir of pathEntries()) {
    signal?.throwIfAborted();
    const node = join(dir, binary);
    if (!(await accessible(node, constants.X_OK))) continue;
    const child = spawn(node, ["--version"], {
      cwd: storage,
      env: runtimeEnv(node),
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
    });
    let version = "";
    child.stdout.on("data", (chunk: Buffer) => {
      if (version.length < 128) version += chunk.toString();
    });
    const { code } = await closed(child);
    signal?.throwIfAborted();
    const match = /^v(\d+)\.\d+\.\d+$/.exec(version.trim());
    if (code === 0 && match && Number(match[1]) >= 24) return { node, version: version.trim() };
  }
  throw new PiError(
    "Install Node.js 24+ with npm where the workspace runs. Put Node on VS Code's PATH and reload the window.",
  );
}

async function findNpm(node: string) {
  const dirs = new Set([dirname(node), dirname(await realpath(node)), ...pathEntries()]);
  for (const dir of dirs) {
    for (const relative of [
      "node_modules/npm/bin/npm-cli.js",
      "../lib/node_modules/npm/bin/npm-cli.js",
      "../share/nodejs/npm/bin/npm-cli.js",
    ]) {
      const candidate = join(dir, relative);
      if (await accessible(candidate)) return candidate;
    }
    if (process.platform !== "win32") {
      const candidate = await realpath(join(dir, "npm")).catch(() => undefined);
      if (candidate?.endsWith("/npm-cli.js")) return candidate;
    }
  }
  throw new PiError("npm was not found. Install Node.js 24+ with npm and reload VS Code.");
}

async function versionAt(root: string, name: string) {
  try {
    const value: unknown = JSON.parse(await readFile(join(root, "node_modules", name, "package.json"), "utf8"));
    return isRecord(value) ? value.version : undefined;
  } catch {
    return undefined;
  }
}

async function hasRuntime(root: string) {
  const [ahp, pi, hostCli, piCli] = await Promise.all([
    versionAt(root, AHP_PACKAGE),
    versionAt(root, PI_PACKAGE),
    accessible(join(root, HOST_CLI)),
    accessible(join(root, PI_CLI)),
  ]);
  return ahp === AHP_VERSION && pi === PI_VERSION && hostCli && piCli;
}

export class Runtime {
  readonly directory: string;
  constructor(readonly storage: string) {
    this.directory = join(storage, `runtime-${AHP_VERSION}-${PI_VERSION}`);
  }
  get hostCli() {
    return join(this.directory, HOST_CLI);
  }
  get piCli() {
    return join(this.directory, PI_CLI);
  }
  installed() {
    return hasRuntime(this.directory);
  }

  async loginProviders(
    node: string,
    agentDirectory: string | undefined,
    signal: AbortSignal,
  ): Promise<LoginProvider[]> {
    const { stdout } = await runNode(node, ["--input-type=module", "--eval", LIST_LOGIN_PROVIDERS], {
      cwd: this.directory,
      env: { ...runtimeEnv(node), PI_CODING_AGENT_DIR: agentDirectory, PI_OFFLINE: "1" },
      windowsHide: true,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      maxBuffer: 128 * 1024,
    });
    const providers: unknown = JSON.parse(stdout);
    if (!Array.isArray(providers)) throw new PiError("Pi returned an invalid provider list.");
    return providers
      .filter(
        (provider: unknown): provider is LoginProvider =>
          isRecord(provider) &&
          typeof provider.id === "string" &&
          /^[a-z0-9][a-z0-9._-]*$/i.test(provider.id) &&
          typeof provider.name === "string" &&
          typeof provider.oauth === "boolean" &&
          typeof provider.apiKey === "boolean" &&
          (provider.oauth || provider.apiKey),
      )
      .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
  }

  async acquire(onCompromised: () => void) {
    try {
      await mkdir(this.storage, { recursive: true, mode: 0o700 });
      return await lockfile.lock(this.storage, { stale: 20000, onCompromised });
    } catch {
      throw new PiError(
        "Could not lock Pi's storage. Close the other Pi window or check storage permissions. After a crash, wait 20 seconds and retry.",
      );
    }
  }

  async install(node: string, signal: AbortSignal, beforeReplace?: () => Promise<void>) {
    const npm = await findNpm(node);
    signal.throwIfAborted();
    const staging = await mkdtemp(join(this.storage, "install-"));
    try {
      await writeFile(
        join(staging, "package.json"),
        JSON.stringify({
          private: true,
          // npm 12 requires approval for known native lifecycle scripts.
          allowScripts: { "node-pty": true, "@parcel/watcher": true, protobufjs: true },
        }),
        { mode: 0o600 },
      );
      signal.throwIfAborted();
      const spawned = spawn(
        node,
        [
          npm,
          "install",
          "--prefix",
          staging,
          "--no-global",
          "--no-audit",
          "--no-fund",
          "--save-exact",
          "--logs-max=0",
          "--",
          `${AHP_PACKAGE}@${AHP_VERSION}`,
          `${PI_PACKAGE}@${PI_VERSION}`,
        ],
        {
          cwd: staging,
          env: runtimeEnv(node),
          stdio: "ignore",
          windowsHide: true,
          signal: AbortSignal.any([signal, AbortSignal.timeout(300000)]),
        },
      );
      const { code } = await closed(spawned);
      signal.throwIfAborted();
      if (code !== 0 || !(await hasRuntime(staging)))
        throw new PiError(
          "npm could not install Pi. Check registry access and the node-pty build requirements. Then run Pi: Set up Pi again.",
        );
      signal.throwIfAborted();
      await beforeReplace?.();
      signal.throwIfAborted();
      await this.replace(staging);
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async replace(staging: string) {
    const backup = `${this.directory}.backup-${randomUUID()}`;
    let backedUp = false;
    try {
      await rename(this.directory, backup);
      backedUp = true;
    } catch (error) {
      if (!isRecord(error) || error.code !== "ENOENT") throw error;
    }
    try {
      await rename(staging, this.directory);
    } catch {
      if (backedUp) await rename(backup, this.directory);
      throw new PiError("Could not move the new runtime into managed storage. Check permissions and retry the update.");
    }
    if (backedUp) await rm(backup, { recursive: true, force: true }).catch(() => {});
  }

  async uninstall() {
    for (const name of await readdir(this.storage)) {
      if (/^runtime-\d+\.\d+\.\d+-\d+\.\d+\.\d+(?:\.backup-[a-f0-9-]+)?$/.test(name)) {
        await rm(join(this.storage, name), { recursive: true, force: true });
      }
    }
  }
}

export interface LaunchOptions {
  node: string;
  cli: string;
  cwd: string;
  stateDir: string;
  agentDirectory?: string;
  port: number;
  token: string;
  signal: AbortSignal;
}

// Stdin ties the CLI to the extension host even if VS Code never calls deactivate.
const parentWatch = 'process.stdin.resume();process.stdin.on("end",()=>{if(!process.emit("SIGTERM"))process.exit(0)});';

export async function startHost({ node, cli, cwd, stateDir, agentDirectory, port, token, signal }: LaunchOptions) {
  if (!validToken(token))
    throw new PiError("The stored Pi connection token is invalid. Remove Pi and set it up again.");
  if (!validPort(port)) throw new PiError("Invalid Pi listener port. Choose a port from 1 to 65535.");
  signal.throwIfAborted();
  const directory = await realpath(cwd).catch(() => {
    throw new PiError("The selected folder is unavailable. Restart Pi and select an existing project folder.");
  });
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, "settings.json");
  const temp = `${path}.${randomUUID()}`;
  try {
    await writeFile(temp, JSON.stringify({ host: LOOPBACK, port, token }), { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
  signal.throwIfAborted();
  const child = spawn(
    node,
    [
      "--import",
      `data:text/javascript,${encodeURIComponent(parentWatch)}`,
      cli,
      "--host",
      LOOPBACK,
      "--port",
      String(port),
    ],
    {
      cwd: directory,
      env: {
        ...runtimeEnv(node),
        PI_AHP_DIR: stateDir,
        PI_CODING_AGENT_DIR: agentDirectory ?? process.env.PI_CODING_AGENT_DIR,
      },
      stdio: ["pipe", "ignore", "pipe"],
      windowsHide: true,
    },
  );
  child.stdin.on("error", () => {});
  const exit = closed(child);
  let stopping: Promise<void> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
      child.stdin.end();
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        child.stderr.destroy();
      }, 2500);
      try {
        await exit;
      } finally {
        clearTimeout(timer);
      }
    })());
  try {
    await waitForListener(child, exit, port, token, signal);
    const health = await probe(port, token, signal);
    if (fileUriKey(health.defaultDirectory) !== pathKey(directory)) {
      throw new PiError("Pi reported a different working folder. Restart Pi and select the intended folder.");
    }
    return { exit, stop, health, port };
  } catch (error) {
    await stop();
    throw error;
  }
}

export type RunningHost = Awaited<ReturnType<typeof startHost>>;

async function waitForListener(
  child: ChildProcess,
  exit: Promise<Exit>,
  port: number,
  token: string,
  signal: AbortSignal,
) {
  const stderr = child.stderr!;
  let tail = "";
  let collision = false;
  const marker = `pi-ahp listening on ws://${LOOPBACK}:${port}?token=${token}`;
  let listening!: () => void;
  const ready = new Promise<void>((resolve) => {
    listening = resolve;
  });
  const onData = (part: Buffer) => {
    tail = (tail + part.toString()).slice(-4096);
    collision ||= tail.includes("EADDRINUSE");
    if (tail.includes(`${marker}\n`) || tail.includes(`${marker}\r\n`)) listening();
  };
  let cancel!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
  });
  const timeout = AbortSignal.timeout(30000);
  let timedOut!: () => void;
  const slow = new Promise<never>((_, reject) => {
    timedOut = () =>
      reject(
        new PiError(
          "Pi did not start within 30 seconds. Check the workspace and provider configuration, then restart Pi.",
        ),
      );
  });
  stderr.on("data", onData);
  signal.addEventListener("abort", cancel, { once: true });
  timeout.addEventListener("abort", timedOut, { once: true });
  try {
    await Promise.race([
      ready,
      cancelled,
      slow,
      exit.then(() => {
        if (collision)
          throw new PortInUse(
            `Pi listener port ${port} is already in use. Choose a different listener port and update any forwarding.`,
          );
        throw new PiError(
          "pi-ahp exited before it was ready. Verify the selected folder and run Pi: Update Runtime to reinstall its dependencies.",
        );
      }),
    ]);
  } finally {
    stderr.off("data", onData);
    stderr.resume(); // Drain without retaining or logging CLI output (which contains the token).
    signal.removeEventListener("abort", cancel);
    timeout.removeEventListener("abort", timedOut);
  }
}
