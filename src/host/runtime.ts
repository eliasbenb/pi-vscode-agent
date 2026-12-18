import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { copyFile, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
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
    /** The pinned versions, such as "pi-ahp 0.7.0 / Pi 1.10.0". */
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
