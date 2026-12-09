import { setTimeout as sleep } from "node:timers/promises";
import { LOOPBACK, parseLoopback, PiError } from "#/common";

export const FORWARDING_SETTING = "remote.localPortHost";

/** Where VS Code on the person's computer reaches Pi. The address is always a loopback one. */
export type EditorEndpoint = {
  address: string;
  port: number;
  method: "direct" | "vscode" | "manual";
};

export function checkPrivateForwarding(localPortHost: string | undefined) {
  if (localPortHost && localPortHost !== "localhost") {
    throw new PiError(
      "Keep Pi's port private. Set remote.localPortHost to \"localhost\", close Pi's public forward, then restart Pi.",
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
  // VS Code forwards 0.0.0.0 as the remote's loopback. If it echoes the address back, nothing was forwarded.
  const timeout = new AbortController();
  const wait = AbortSignal.any([timeout.signal, signal]);
  try {
    signal.throwIfAborted();
    // The resolver never sees the token, and only a plain loopback forward is accepted.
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
