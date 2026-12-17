import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { copyFile, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { isRecord, PiError, sha256 } from "#/common";
import { ifExists, readJson } from "#/host/files";
import { withLock } from "#/host/locks";
import { isManagedNodeDirectory, ManagedNode } from "#/host/managed-node";
import { accessible, closed, findSystemNode, runtimeEnv, type NodeTools } from "#/host/node";

const AHP_PACKAGE = "pi-ahp";
const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const MANIFEST = ["package.json", "package-lock.json"];
const HOST_CLI = join("node_modules", AHP_PACKAGE, "dist", "bin", "cli.js");
const PI_CLI = join("node_modules", PI_PACKAGE, "dist", "bundle", "cli.js");
/** Runtimes and Node.js copies this extension installs in its storage, whichever version installed them. */
const isInstall = (name: string) => name.startsWith("runtime-") || isManagedNodeDirectory(name);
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

async function versionAt(root: string, name: string) {
  const manifest = await readJson(join(root, "node_modules", name, "package.json"));
  return isRecord(manifest) && typeof manifest.version === "string" ? manifest.version : undefined;
}

async function hasRuntime(root: string) {
  const clis = await Promise.all([accessible(join(root, HOST_CLI)), accessible(join(root, PI_CLI))]);
  return clis.every(Boolean);
}

/**
 * The pi-ahp and Pi that the extension pins in `template`, a package.json and its lockfile. Each host installs
 * exactly that lockfile into the extension's `storage`, in a folder named after it, so a host installs again only
 * when the locked packages change.
 */
export class Runtime {
  /** Reads the pins the extension ships in `template`. */
  static load(storage: string, template: string) {
    const { dependencies }: { dependencies: Record<string, string> } = JSON.parse(
      readFileSync(join(template, "package.json"), "utf8"),
    );
    const lock = readFileSync(join(template, "package-lock.json"), "utf8");
    const label = `pi-ahp ${dependencies[AHP_PACKAGE]} / Pi ${dependencies[PI_PACKAGE]}`;
    return new Runtime(storage, template, label, join(storage, `runtime-${sha256(lock).slice(0, 16)}`));
  }

  readonly managedNode: ManagedNode | undefined;

  private constructor(
    readonly storage: string,
    private readonly template: string,
    /** The pinned versions, such as "pi-ahp 0.6.5 / Pi 1.8.0". */
    readonly label: string,
    readonly directory: string,
  ) {
    this.managedNode = ManagedNode.forHost(storage);
  }

  get hostCli() {
    return join(this.directory, HOST_CLI);
  }

  get piCli() {
    return join(this.directory, PI_CLI);
  }

  get managedProfile() {
    return join(this.storage, "profile");
  }

  /** Discovery never downloads anything, including during an automatic restart or for a Pi terminal. */
  async resolveNode(withNpm: boolean, signal: AbortSignal) {
    return (await findSystemNode(this.storage, withNpm, signal)) ?? this.managedNode?.installed(signal);
  }

  installed() {
    return hasRuntime(this.directory);
  }

  /** What's actually installed, for diagnostics. */
  installedPackages() {
    return Promise.all(
      [AHP_PACKAGE, PI_PACKAGE].map(async (name) => {
        const version = (await versionAt(this.directory, name)) ?? "not installed";
        return `${name} ${version} (${join(this.directory, "node_modules", name)})`;
      }),
    );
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

  async logout(node: string, profile: string, provider: string, signal: AbortSignal) {
    try {
      await runNode(node, [this.piCli, "auth", "logout", provider], {
        env: { ...runtimeEnv(node), PI_CODING_AGENT_DIR: profile, PI_OFFLINE: "1" },
        windowsHide: true,
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      });
    } catch {
      signal.throwIfAborted();
      throw new PiError("Pi couldn't sign out of this profile. Try signing out from Pi directly.");
    }
  }

  withInstallation<T>(signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>) {
    const busy = "Another Pi window is using this install. Wait a moment and try again.";
    return withLock(join(this.storage, "installation"), signal, busy, work);
  }

  async install({ node, npm }: NodeTools, signal: AbortSignal, beforeReplace?: () => Promise<void>) {
    signal.throwIfAborted();
    if (!npm) throw new PiError("Couldn't find npm for Pi's runtime installation.");
    const staging = await mkdtemp(join(this.storage, "install-"));
    try {
      for (const file of MANIFEST) await copyFile(join(this.template, file), join(staging, file));
      signal.throwIfAborted();
      const spawned = spawn(node, [npm, "ci", "--prefix", staging, "--no-audit", "--no-fund", "--logs-max=0"], {
        cwd: staging,
        env: runtimeEnv(node),
        stdio: "ignore",
        windowsHide: true,
        signal: AbortSignal.any([signal, AbortSignal.timeout(300000)]),
      });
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
    const backedUp = await ifExists(rename(this.directory, backup).then(() => true));
    try {
      await rename(staging, this.directory);
    } catch {
      if (backedUp) await rename(backup, this.directory);
      throw new PiError("Couldn't save the new Pi install. Check the storage folder's permissions and try again.");
    }
    if (backedUp) await rm(backup, { recursive: true, force: true }).catch(() => {});
  }

  /** Removes the runtimes and Node.js copies that earlier versions of the extension installed. */
  async removeOthers() {
    for (const name of await readdir(this.storage)) {
      const path = join(this.storage, name);
      if (isInstall(name) && path !== this.directory && path !== this.managedNode?.directory)
        await rm(path, { recursive: true, force: true });
    }
  }

  async uninstall() {
    for (const name of await readdir(this.storage))
      if (isInstall(name)) await rm(join(this.storage, name), { recursive: true, force: true });
  }
}
