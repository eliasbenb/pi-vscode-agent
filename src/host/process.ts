import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { probe } from "#/ahp/client";
import { fileUriKey, LOOPBACK, pathKey, PiError, PortInUse, validPort, validToken } from "#/common";
import { BROKER_ENV, BROKER_FILE, connectBroker, readBrokerEndpoint, type CredentialSource } from "#/host/broker";
import { writeFileAtomic } from "#/host/files";
import { closed, runtimeEnv, type Exit } from "#/host/node";

export interface LaunchOptions {
  node: string;
  cli: string;
  preload: string;
  cwd: string;
  stateDir: string;
  history: string;
  profileDirectory: string;
  /** Serve Pi's credentials from VS Code instead of the profile's auth.json. */
  credentials?: CredentialSource;
  /** 0 lets the system choose. */
  port: number;
  token: string;
  /** Pi serves a remote window, which sends `vscode-remote:` URIs. */
  remote?: boolean;
  signal: AbortSignal;
}

export async function startHost(options: LaunchOptions) {
  const { node, cli, preload, cwd, stateDir, history, profileDirectory, credentials, port, token, signal } = options;
  if (!validToken(token)) throw new PiError("Pi's token is invalid. Run Pi: Disconnect, then Pi: Set Up Chat.");
  if (port !== 0 && !validPort(port)) throw new PiError("Choose a port from 1 to 65535.");
  signal.throwIfAborted();
  const folder = await realpath(cwd).catch(() => {
    throw new PiError("Pi's folder isn't available. Run Pi: Restart Host to pick another one.");
  });
  for (const directory of [stateDir, history, profileDirectory])
    await mkdir(directory, { recursive: true, mode: 0o700 });
  await rm(join(stateDir, BROKER_FILE), { force: true });
  const savePort = (port: number) =>
    writeFileAtomic(join(stateDir, "settings.json"), JSON.stringify({ host: LOOPBACK, port, token }));
  // pi-ahp reads the token from here, which keeps it out of the command line. It rejects port 0 in this file,
  // so `--port` carries the real one.
  await savePort(port || 1);
  signal.throwIfAborted();
  const child = spawn(
    node,
    ["--import", pathToFileURL(preload).href, cli, "--host", LOOPBACK, "--port", String(port)],
    {
      cwd: folder,
      env: {
        ...runtimeEnv(node),
        PI_AHP_DIR: stateDir,
        PI_VSCODE_HISTORY: history,
        PI_CODING_AGENT_DIR: profileDirectory,
        [BROKER_ENV]: credentials ? "1" : undefined,
        PI_VSCODE_REMOTE: options.remote ? "1" : undefined,
      },
      // Pi stops when stdin closes, so it never outlives the extension host that started it.
      stdio: ["pipe", "ignore", "pipe"],
      windowsHide: true,
    },
  );
  child.stdin?.on("error", () => {});
  child.stderr?.on("error", () => {});
  const exit = closed(child);
  let stopping: Promise<void> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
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
  // Pi asks for credentials while it starts, before it listens.
  const brokered = credentials && attachBroker(stateDir, credentials, exit, signal);
  brokered?.catch(() => {});
  try {
    const bound = await waitForListener(child, exit, port, token, signal);
    const broker = await brokered;
    const health = await probe({ port: bound, token, signal });
    if (fileUriKey(health.defaultDirectory) !== pathKey(folder))
      throw new PiError("Pi started in a different folder. Run Pi: Restart Host.");
    if (port === 0) {
      signal.throwIfAborted();
      await savePort(bound);
    }
    return { exit, stop, health, port: bound, broker };
  } catch (error) {
    void brokered?.then(
      (broker) => broker.close(),
      () => {},
    );
    await stop();
    throw error;
  }
}

async function attachBroker(directory: string, source: CredentialSource, exit: Promise<Exit>, signal: AbortSignal) {
  let exited = false;
  void exit.then(() => (exited = true));
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  for (;;) {
    const endpoint = await readBrokerEndpoint(directory);
    if (endpoint) return connectBroker(endpoint, source, signal);
    if (exited) throw new PiError("Pi stopped before it could connect. Run Pi: Restart Host.");
    deadline.throwIfAborted();
    await delay(50, undefined, { signal: deadline });
  }
}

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
  const marker = new RegExp(`pi-ahp listening on ws://127\\.0\\.0\\.1:(\\d{1,5})\\?token=${token}\\r?\\n`);
  const ready = Promise.withResolvers<number>();
  const onData = (part: Buffer) => {
    tail = (tail + part.toString()).slice(-4096);
    collision ||= tail.includes("EADDRINUSE");
    const bound = Number(marker.exec(tail)?.[1]);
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
    // Keep draining, but don't keep or log Pi's output: it contains the token.
    stderr.resume();
    signal.removeEventListener("abort", cancel);
    timeout.removeEventListener("abort", slow);
  }
}
