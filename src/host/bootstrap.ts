import { realpathSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isRecord } from "#/common";
import { BROKER_FILE, serveBroker } from "#/host/credentials/broker";
import { writeFileAtomic } from "#/host/files";

const MANAGED = "PI_VSCODE_CREDENTIALS";
const SDK_AUTH = "PI_VSCODE_SDK_AUTH";
export const HOST_PROCESS_ENV = "PI_VSCODE_HOST_PID";
export const SDK_AUTH_INSTALLED = Symbol.for("pi-vscode-agent.sdk-auth");

export const usesManagedCredentials = () => process.env[MANAGED] === "1";

export function hostBootstrapEnv(preload: string, managed: boolean): NodeJS.ProcessEnv {
  return {
    [MANAGED]: managed ? "1" : undefined,
    [SDK_AUTH]: undefined,
    [HOST_PROCESS_ENV]: undefined,
    NODE_OPTIONS: managed ? `--require=${JSON.stringify(join(dirname(preload), "sdk-preload.cjs"))}` : undefined,
  };
}

function sdkModule(cli: URL) {
  try {
    const manifest = findPackageJSON("@earendil-works/pi-coding-agent", cli);
    if (manifest) return pathToFileURL(realpathSync(join(dirname(manifest), "dist", "core", "model-runtime.js"))).href;
  } catch (error) {
    if (!isRecord(error) || (error.code !== "ERR_MODULE_NOT_FOUND" && error.code !== "ENOENT")) throw error;
  }
}

export async function startCredentialBroker(cli: URL) {
  const directory = process.env.PI_AHP_DIR;
  if (!directory || !isAbsolute(directory)) throw new Error("PI_AHP_DIR must be absolute");
  const module = sdkModule(cli);
  const profile = process.env.PI_CODING_AGENT_DIR;
  const broker = await serveBroker();
  try {
    await writeFileAtomic(join(directory, BROKER_FILE), JSON.stringify(broker.endpoint));
  } catch (error) {
    broker.close();
    throw error;
  }
  if (module && profile) {
    process.env[SDK_AUTH] = JSON.stringify({ module, directory, profile, instance: broker.endpoint.runtime.id });
  }
}

export function readSdkAuth() {
  const raw = process.env[SDK_AUTH];
  if (!raw) return;
  const auth: unknown = JSON.parse(raw);
  if (
    !isRecord(auth) ||
    typeof auth.module !== "string" ||
    typeof auth.profile !== "string" ||
    typeof auth.directory !== "string" ||
    typeof auth.instance !== "string"
  ) {
    throw new Error("Invalid Pi credential bootstrap. Run Pi: Restart Host.");
  }
  return { module: auth.module, profile: auth.profile, directory: auth.directory, instance: auth.instance };
}
