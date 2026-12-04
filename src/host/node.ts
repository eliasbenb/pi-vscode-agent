import { type ChildProcess } from "node:child_process";
import { delimiter, dirname } from "node:path";

export function runtimeEnv(node: string): NodeJS.ProcessEnv {
  const env = { ...process.env, NODE_OPTIONS: undefined, NODE_PATH: undefined } as NodeJS.ProcessEnv;
  const key =
    Object.keys(env).find((key) => (process.platform === "win32" ? key.toLowerCase() === "path" : key === "PATH")) ??
    "PATH";
  env[key] = [dirname(node), env[key]].filter(Boolean).join(delimiter);
  return env;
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
