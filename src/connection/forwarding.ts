import { setTimeout as sleep } from "node:timers/promises";
import { LOOPBACK, parseLoopback, PiError } from "#/common";

export const FORWARDING_SETTING = "remote.localPortHost";

export type EditorEndpoint = {
  address: string;
  port: number;
  method: "direct" | "vscode" | "manual";
};

export function checkPrivateForwarding(localPortHost: string | undefined) {
  if (localPortHost && localPortHost !== "localhost") {
    throw new PiError(
      'Pi requires private port forwarding. Set remote.localPortHost to "localhost", close any existing Pi forward on all interfaces, and restart Pi.',
    );
  }
}

export function directEndpoint(port: number, method: "direct" | "manual"): EditorEndpoint {
  return { address: `${LOOPBACK}:${port}`, port, method };
}

export async function resolveForwardedEndpoint(
  port: number,
  resolveExternalUri: (uri: string) => PromiseLike<string>,
  signal: AbortSignal,
): Promise<EditorEndpoint | undefined> {
  // VS Code forwards 0.0.0.0 as remote loopback. If asExternalUri echoes the input, reject it.
  const timeout = new AbortController();
  const wait = AbortSignal.any([timeout.signal, signal]);
  try {
    signal.throwIfAborted();
    // Send no token to the resolver. Accept only a plain loopback TCP forward.
    const resolved = await Promise.race([
      Promise.resolve()
        .then(() => resolveExternalUri(`http://0.0.0.0:${port}/`))
        .catch(() => undefined),
      sleep(5000, undefined, { signal: wait }).catch(() => undefined),
    ]);
    signal.throwIfAborted();
    if (!resolved) return;
    const authority = /^http:\/\/([^/]+)\/?$/i.exec(resolved)?.[1];
    const endpoint = authority && parseLoopback(authority);
    if (endpoint) return { ...endpoint, method: "vscode" };
  } finally {
    timeout.abort();
  }
}
