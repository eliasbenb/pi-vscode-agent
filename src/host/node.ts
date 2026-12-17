import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";

export interface NodeTools {
  readonly node: string;
  readonly npm?: string;
}

export const NODE_BINARY = process.platform === "win32" ? "node.exe" : "node";

export function accessible(path: string, mode = constants.R_OK) {
  return access(path, mode).then(
    () => true,
    () => false,
  );
}

function pathEntries() {
  return (process.env.PATH ?? "")
    .split(delimiter)
    .map((path) => path.replace(/^"|"$/g, ""))
    .filter(isAbsolute);
}

export async function nodeVersion(node: string, cwd: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!(await accessible(node, constants.X_OK))) return;
  const child = spawn(node, ["--version"], {
    cwd,
    env: runtimeEnv(node),
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
  });
  let version = "";
  child.stdout.on("data", (chunk: Buffer) => {
    if (version.length < 128) version += chunk.toString();
  });
  const { code } = await closed(child);
  signal.throwIfAborted();
  if (code === 0) return /^v(\d+\.\d+\.\d+)$/.exec(version.trim())?.[1];
}

async function findNpm(node: string) {
  const dirs = new Set([dirname(node), dirname(await realpath(node).catch(() => node)), ...pathEntries()]);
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
}

/** Ignores relative PATH entries so a project cannot supply the executable. */
export async function findSystemNode(
  storage: string,
  withNpm: boolean,
  signal: AbortSignal,
): Promise<NodeTools | undefined> {
  for (const dir of pathEntries()) {
    const node = join(dir, NODE_BINARY);
    const version = await nodeVersion(node, storage, signal);
    if (!version || Number(version.split(".")[0]) < 24) continue;
    if (!withNpm) return { node };
    const npm = await findNpm(node);
    signal.throwIfAborted();
    if (npm) return { node, npm };
  }
}

/** PATH with `node`'s folder first, so what Pi runs finds the same Node.js and npm. */
export function nodeOnPath(node: string) {
  const key =
    Object.keys(process.env).find((key) =>
      process.platform === "win32" ? key.toLowerCase() === "path" : key === "PATH",
    ) ?? "PATH";
  return { [key]: [dirname(node), process.env[key]].filter(Boolean).join(delimiter) };
}

export function runtimeEnv(node: string): NodeJS.ProcessEnv {
  return { ...process.env, NODE_OPTIONS: undefined, NODE_PATH: undefined, ...nodeOnPath(node) };
}

export interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export function closed(child: ChildProcess): Promise<Exit> {
  return new Promise((done) => {
    // Abort emits `error` before the child and pipes have actually closed.
    child.on("error", () => {});
    child.once("close", (code, signal) => done({ code, signal }));
  });
}
