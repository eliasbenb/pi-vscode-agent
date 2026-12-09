import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const LOOPBACK = "127.0.0.1";

/** An error whose message is written for the person using Pi. */
export class PiError extends Error {}
export class PortInUse extends PiError {}

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parsePort(value: string): number | undefined {
  if (!/^\d{1,5}$/.test(value.trim())) return;
  const port = Number(value);
  if (port >= 1 && port <= 65535) return port;
}

export function validPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

export function validToken(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

export function parseLoopback(authority: string) {
  const match = /^(localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})$/i.exec(authority);
  const host = match?.[1]?.toLowerCase();
  const port = parsePort(match?.[2] ?? "");
  if (host && port) return { address: `${host}:${port}`, port };
}

export function pathKey(path: string) {
  const normalized = resolve(path);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function fileUriKey(uri: unknown): string | undefined {
  if (typeof uri !== "string") return;
  try {
    return pathKey(fileURLToPath(uri));
  } catch {
    return;
  }
}
