import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { isRecord, PiError } from "#/common";
import { withLock } from "#/host/locks";
import { closed, runtimeEnv } from "#/host/node";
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

function pathEntries() {
  return (process.env.PATH ?? "")
    .split(delimiter)
    .map((path) => path.replace(/^"|"$/g, ""))
    .filter(isAbsolute);
}

/** A configured Pi profile on the host, or undefined for the extension's managed profile. */
export function selectAgentDirectory(configured: string | undefined) {
  const directory = configured?.trim();
  if (!directory) return;
  if (!isAbsolute(directory))
    throw new PiError("Use an absolute path for piAgent.profileDirectory, or clear it to use the managed profile.");
  return directory;
}

export const PROFILE_FILES = ["settings.json", "models.json"] as const;
export type ProfileFiles = Partial<Record<(typeof PROFILE_FILES)[number], string>>;

/** Mirror the desktop's copy of the managed profile's files onto this machine. */
export async function writeManagedProfile(directory: string, files: ProfileFiles) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const name of PROFILE_FILES) {
    const path = join(directory, name);
    const text = files[name];
    if (text === undefined) {
      await rm(path, { force: true });
      continue;
    }
    const temp = `${path}.${randomUUID()}`;
    try {
      await writeFile(temp, text, { mode: 0o600, flag: "wx" });
      await rename(temp, path);
    } finally {
      await rm(temp, { force: true });
    }
  }
}

function accessible(path: string, mode = constants.R_OK) {
  return access(path, mode).then(
    () => true,
    () => false,
  );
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
  throw new PiError("Install Node.js 24 or later with npm in this workspace's environment, then reload VS Code.");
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
  throw new PiError("Couldn't find npm. Install it with Node.js 24 or later and reload VS Code.");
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
  get managedProfile() {
    return join(this.storage, "profile");
  }
  get piCli() {
    return join(this.directory, PI_CLI);
  }
  installed() {
    return hasRuntime(this.directory);
  }
  /** Versions and paths read from the installed packages, not the pinned constants. */
  async installedPackages() {
    const [ahp, pi] = await Promise.all([
      versionAt(this.directory, AHP_PACKAGE),
      versionAt(this.directory, PI_PACKAGE),
    ]);
    const show = (name: string, version: unknown) =>
      `${name} ${typeof version === "string" ? version : "not installed"} (${join(this.directory, "node_modules", name)})`;
    return [show(AHP_PACKAGE, ahp), show(PI_PACKAGE, pi)];
  }

  async loginProviders(node: string, agentDirectory: string, signal: AbortSignal): Promise<LoginProvider[]> {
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

  withInstallation<T>(signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>) {
    return withLock(join(this.storage, "installation"), signal, work);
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
          "npm couldn't install Pi. Check that npm can reach the registry and build node-pty, then try again.",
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
      throw new PiError("Couldn't save the new Pi install. Check the storage folder's permissions and try again.");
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
