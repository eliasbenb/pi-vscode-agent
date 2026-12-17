import { createHash } from "node:crypto";

export const LOOPBACK = "127.0.0.1";
/** Set in a Pi host, so the processes it starts don't start another. */
export const HOST_PROCESS_ENV = "PI_VSCODE_HOST_PID";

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
