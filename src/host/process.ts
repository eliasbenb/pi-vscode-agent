import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { probe } from "#/ahp/client";
import { fileUriKey, LOOPBACK, pathKey, PiError, PortInUse, validPort, validToken } from "#/common";
import {
  BROKER_ENV,
  BROKER_FILE,
  connectBroker,
  readBrokerEndpoint,
  type BrokerConnection,
  type CredentialSource,
} from "#/host/broker";
import { closed, runtimeEnv, type Exit } from "#/host/node";

export interface LaunchOptions {
  node: string;
  cli: string;
  preload: string;
  cwd: string;
  stateDir: string;
  history: string;
  agentDirectory: string;
  /** Serve Pi's credentials from VS Code instead of the profile's auth.json. */
  credentials?: CredentialSource;
  port: number;
  token: string;
  signal: AbortSignal;
  lease?: { directory: string; generation: string };
  remote?: boolean;
  authority?: string;
}

export async function startHost({
  node,
  cli,
  preload,
  cwd,
  stateDir,
  history,
  agentDirectory,
  credentials,
  port,
  token,
  signal,
  lease,
  remote,
  authority,
}: LaunchOptions) {
  if (!validToken(token))
    throw new PiError("Pi's token is invalid. Remove Pi from this workspace and set it up again.");
  if (port !== 0 && !validPort(port)) throw new PiError("Choose a port from 1 to 65535.");
  signal.throwIfAborted();
  const directory = await realpath(cwd).catch(() => {
    throw new PiError("Pi's folder isn't available. Run Pi: Restart Host to pick another one.");
  });
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await mkdir(history, { recursive: true, mode: 0o700 });
  await mkdir(agentDirectory, { recursive: true, mode: 0o700 });
  await rm(join(stateDir, BROKER_FILE), { force: true });
  const path = join(stateDir, "settings.json");
  const savePort = async (port: number) => {
    const temp = `${path}.${randomUUID()}`;
    try {
      await writeFile(temp, JSON.stringify({ host: LOOPBACK, port, token }), { mode: 0o600, flag: "wx" });
      await rename(temp, path);
    } finally {
      await rm(temp, { force: true });
    }
  };
  // pi-ahp validates its settings file before reading CLI flags. Zero is valid
  // only as a CLI override; it never binds the placeholder port.
  await savePort(port || 1);
  signal.throwIfAborted();
  const child = spawn(
    node,
    ["--import", pathToFileURL(preload).href, cli, "--host", LOOPBACK, "--port", String(port)],
    {
      cwd: directory,
      env: {
        ...runtimeEnv(node),
        PI_AHP_DIR: stateDir,
        PI_VSCODE_HISTORY: history,
        PI_CODING_AGENT_DIR: agentDirectory,
        [BROKER_ENV]: credentials ? "1" : undefined,
        PI_VSCODE_LEASE: lease?.directory,
        PI_VSCODE_GENERATION: lease?.generation,
        PI_VSCODE_REMOTE: remote ? "1" : undefined,
        PI_VSCODE_AUTHORITY: remote ? authority : undefined,
      },
      detached: Boolean(lease),
      stdio: [lease ? "ignore" : "pipe", "ignore", "pipe"],
      windowsHide: true,
    },
  );
  child.stdin?.on("error", () => {});
  child.stderr?.on("error", () => {});
  const exit = closed(child);
  let stopping: Promise<void> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
      if (lease) await writeFile(join(lease.directory, "stop"), "", { mode: 0o600 }).catch(() => {});
      else child.stdin?.end();
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        child.stderr?.destroy();
      }, 4500);
      try {
        await exit;
      } finally {
        clearTimeout(timer);
      }
    })());
  // Pi asks for credentials while it starts, before it listens.
  const brokered = credentials && attachBroker(stateDir, credentials, exit, signal);
  brokered?.catch(() => {});
  let broker: BrokerConnection | undefined;
  try {
    const boundPort = await waitForListener(child, exit, port, token, signal);
    broker = await brokered;
    const health = await probe(boundPort, token, signal);
    if (fileUriKey(health.defaultDirectory) !== pathKey(directory))
      throw new PiError("Pi started in a different folder. Run Pi: Restart Host.");
    if (port === 0) {
      signal.throwIfAborted();
      await savePort(boundPort);
    }
    const detach = () => {
      if (!lease) throw new Error("Only a leased host can be detached");
      child.stderr?.destroy();
      child.unref();
    };
    return { exit, stop, detach, health, port: boundPort, broker };
  } catch (error) {
    void brokered?.then(
      (connection) => connection.close(),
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
  const cancelled = Promise.withResolvers<never>();
  const cancel = () => cancelled.reject(signal.reason);
  const timeout = AbortSignal.timeout(30000);
  const slow = () =>
    cancelled.reject(
      new PiError("Pi didn't start within 30 seconds. Check the folder and your Pi profile, then try again."),
    );
  stderr.on("data", onData);
  signal.addEventListener("abort", cancel, { once: true });
  timeout.addEventListener("abort", slow, { once: true });
  try {
    signal.throwIfAborted();
    return await Promise.race([
      ready.promise,
      cancelled.promise,
      exit.then(() => {
        if (collision)
          throw new PortInUse(`Pi port ${port} is already in use. Choose another port and update any forwarding.`);
        throw new PiError(
          "Pi stopped before it could connect. Check the project folder or run Pi: Update Runtime to reinstall it.",
        );
      }),
    ]);
  } finally {
    stderr.off("data", onData);
    stderr.resume(); // Drain without retaining or logging CLI output (which contains the token).
    signal.removeEventListener("abort", cancel);
    timeout.removeEventListener("abort", slow);
  }
}
