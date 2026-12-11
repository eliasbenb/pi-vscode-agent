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

export async function waitForForward<T>(request: () => PromiseLike<T>, signal: AbortSignal): Promise<T | undefined> {
  const timeout = new AbortController();
  const wait = AbortSignal.any([timeout.signal, signal]);
  try {
    signal.throwIfAborted();
    const result = await Promise.race([
      Promise.resolve()
        .then(request)
        .catch(() => undefined),
      sleep(5000, undefined, { signal: wait }).catch(() => undefined),
    ]);
    signal.throwIfAborted();
    return result;
  } finally {
    timeout.abort();
  }
}

/** The forward must be a direct HTTP loopback listener, not a URL with a path, token, or proxy. */
export function forwardedEndpoint(uri: string): EditorEndpoint | undefined {
  const authority = /^http:\/\/([^/]+)\/?$/i.exec(uri)?.[1];
  const endpoint = authority && parseLoopback(authority);
  if (endpoint) return { ...endpoint, method: "vscode" };
}

export async function resolveForwardedEndpoint(
  port: number,
  resolveExternalUri: (uri: string) => PromiseLike<string>,
  signal: AbortSignal,
): Promise<EditorEndpoint | undefined> {
  // VS Code forwards 0.0.0.0 as the remote's loopback. If it echoes the address back, nothing was forwarded.
  const resolved = await waitForForward(() => resolveExternalUri(`http://0.0.0.0:${port}/`), signal);
  return resolved ? forwardedEndpoint(resolved) : undefined;
}
