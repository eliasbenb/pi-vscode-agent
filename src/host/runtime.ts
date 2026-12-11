import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { isRecord, PiError } from "#/common";
import { ifExists, readJson } from "#/host/files";
import { withLock } from "#/host/locks";
import { isManagedNodeDirectory, ManagedNode } from "#/host/managed-node";
import { accessible, closed, findSystemNode, runtimeEnv, type NodeTools } from "#/host/node";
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

async function versionAt(root: string, name: string) {
  const manifest = await readJson(join(root, "node_modules", name, "package.json"));
  return isRecord(manifest) && typeof manifest.version === "string" ? manifest.version : undefined;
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
  readonly managedNode: ManagedNode | undefined;

  constructor(readonly storage: string) {
    this.directory = join(storage, `runtime-${AHP_VERSION}-${PI_VERSION}`);
    this.managedNode = ManagedNode.forHost(storage);
  }

  /** Discovery never downloads anything, including during an automatic restart or sign-in. */
  async resolveNode(withNpm: boolean, signal: AbortSignal) {
    return (await findSystemNode(this.storage, withNpm, signal)) ?? this.managedNode?.installed(signal);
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
  /** What's actually installed, which can differ from the pinned versions. */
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
    const backedUp = await ifExists(rename(this.directory, backup).then(() => true));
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
      if (isManagedNodeDirectory(name) || /^runtime-\d+\.\d+\.\d+-\d+\.\d+\.\d+(?:\.backup-[a-f0-9-]+)?$/.test(name)) {
        await rm(join(this.storage, name), { recursive: true, force: true });
      }
    }
  }
}
