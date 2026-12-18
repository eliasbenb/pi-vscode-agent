import { spawn, type ChildProcess } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { probe } from "#/ahp/client";
import { HOST_PROCESS_ENV, LOOPBACK, PiError, PortInUse, validPort } from "#/common";
import { writeFileAtomic } from "#/host/files";
import { closed, runtimeEnv, type Exit } from "#/host/node";

interface LaunchOptions {
  node: string;
  cli: string;
  preload: string;
  cwd: string;
  stateDirectory: string;
  history: string;
  profileDirectory: string;
  /** 0 lets the system choose. */
  port: number;
  token: string;
  /** Pi serves a remote window, which sends `vscode-remote:` URIs. */
  remote?: boolean;
  signal: AbortSignal;
}

export async function startHost(options: LaunchOptions) {
  const { node, cli, preload, cwd, stateDirectory, history, profileDirectory, port, token, signal } = options;
  for (const directory of [stateDirectory, history, profileDirectory])
    await mkdir(directory, { recursive: true, mode: 0o700 });
  // pi-ahp reads the token from here, which keeps it out of the command line. It rejects port 0 in this file,
  // so `--port` carries the real one.
  const settingsPath = join(stateDirectory, "settings.json");
  await writeFileAtomic(settingsPath, JSON.stringify({ host: LOOPBACK, port: port || 1, token }));
  signal.throwIfAborted();
  const child = spawn(
    node,
    ["--import", pathToFileURL(preload).href, cli, "--host", LOOPBACK, "--port", String(port)],
    {
      cwd,
      env: {
        ...runtimeEnv(node),
        PI_AHP_DIR: stateDirectory,
        PI_VSCODE_HISTORY: history,
        PI_CODING_AGENT_DIR: profileDirectory,
        PI_VSCODE_REMOTE: options.remote ? "1" : undefined,
        [HOST_PROCESS_ENV]: undefined,
      },
      // Pi stops when stdin closes, so it never outlives the extension host that started it.
      stdio: ["pipe", "ignore", "pipe"],
      windowsHide: true,
    },
  );
  child.stdin?.on("error", () => {});
  child.stderr?.on("error", () => {});
  const exit = closed(child);
  const startup = new AbortController();
  const starting = AbortSignal.any([signal, startup.signal]);
  let stopping: Promise<void> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
      startup.abort();
      child.stdin?.end();
      const kill = setTimeout(() => {
        child.kill("SIGKILL");
        child.stderr?.destroy();
      }, 4500);
      try {
        await exit;
      } finally {
        clearTimeout(kill);
      }
    })());
  try {
    const bound = await waitForListener(child, exit, port, settingsPath, starting);
    const health = await probe({ port: bound, token, signal });
    return { exit, stop, health, port: bound };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function waitForListener(
  child: ChildProcess,
  exit: Promise<Exit>,
  port: number,
  settingsPath: string,
  signal: AbortSignal,
) {
  const stderr = child.stderr!.setEncoding("utf8");
  let tail = "";
  let collision = false;
  const marker = /^pi-ahp listening on ws:\/\/127\.0\.0\.1:(\d{1,5})\?token=<token in (.+)>\r?\n/m;
  const ready = Promise.withResolvers<number>();
  const onData = (part: string) => {
    tail = (tail + part).slice(-4096);
    collision ||= tail.includes("EADDRINUSE");
    const match = marker.exec(tail);
    if (match?.[2] !== settingsPath) return;
    const bound = Number(match[1]);
    if (validPort(bound) && (!port || bound === port)) ready.resolve(bound);
  };
  const failed = Promise.withResolvers<never>();
  const cancel = () => failed.reject(signal.reason);
  const timeout = AbortSignal.timeout(30000);
  const slow = () =>
    failed.reject(
      new PiError("Pi didn't start within 30 seconds. Check the folder and your Pi profile, then try again."),
    );
  stderr.on("data", onData);
  signal.addEventListener("abort", cancel, { once: true });
  timeout.addEventListener("abort", slow, { once: true });
  try {
    signal.throwIfAborted();
    return await Promise.race([
      ready.promise,
      failed.promise,
      exit.then(() => {
        if (collision)
          throw new PortInUse(`Pi port ${port} is already in use. Run Pi: Configure Ports to choose another.`);
        throw new PiError("Pi stopped before it could connect. Check the project folder or run Pi: Reinstall Runtime.");
      }),
    ]);
  } finally {
    stderr.off("data", onData);
    stderr.resume();
    signal.removeEventListener("abort", cancel);
    timeout.removeEventListener("abort", slow);
  }
}
