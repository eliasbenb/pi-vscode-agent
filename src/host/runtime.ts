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

function npmError(output: string) {
  const lines = output.trim().split(/\r?\n/);
  const errors = lines.filter((line) => line.startsWith("npm error"));
  return (errors.length ? errors : lines).slice(0, 20).join("\n");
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
  readonly managedNode: ManagedNode | undefined;
  private pins?: { label: string; directory: string };

  constructor(
    readonly storage: string,
    private readonly template: string,
  ) {
    this.managedNode = ManagedNode.forHost(storage);
  }

  /** The pinned versions, such as "pi-ahp 0.7.0 / Pi 1.10.0". */
  get label() {
    return this.pinned.label;
  }

  get directory() {
    return this.pinned.directory;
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

  /** Read on first use, so a broken install fails Pi's commands rather than the extension's activation. */
  private get pinned() {
    if (!this.pins) {
      const { dependencies }: { dependencies: Record<string, string> } = JSON.parse(
        readFileSync(join(this.template, "package.json"), "utf8"),
      );
      const lock = readFileSync(join(this.template, "package-lock.json"), "utf8");
      this.pins = {
        label: `pi-ahp ${dependencies[AHP_PACKAGE]} / Pi ${dependencies[PI_PACKAGE]}`,
        directory: join(this.storage, `runtime-${sha256(lock).slice(0, 16)}`),
      };
    }
    return this.pins;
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
      const spawned = spawn(node, [npm, "ci", "--no-audit", "--no-fund", "--logs-max=0", "--loglevel=error"], {
        cwd: staging,
        env: runtimeEnv(node),
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
        signal: AbortSignal.any([signal, AbortSignal.timeout(300000)]),
      });
      let output = "";
      spawned.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        if (output.length < 16384) output += chunk.slice(0, 16384 - output.length);
      });
      const { code } = await closed(spawned);
      signal.throwIfAborted();
      if (code !== 0)
        throw new PiError("npm couldn't install Pi. Run Pi: Show Diagnostics for details.", {
          cause: npmError(output) || (code === null ? "npm was interrupted." : `npm exited with code ${code}.`),
        });
      if (!(await hasRuntime(staging))) throw new PiError("npm finished without installing both Pi and pi-ahp.");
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
