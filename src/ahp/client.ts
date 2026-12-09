import { randomUUID } from "node:crypto";
import WebSocket, { type RawData } from "ws";
import { isRecord, LOOPBACK, PiError, validPort, validToken } from "#/common";
import { AHP_VERSION } from "#/host/versions";

export const ROOT_CHANNEL = "ahp-root://";

export interface Listener {
  port: number;
  token: string;
  signal?: AbortSignal;
}

export interface Health {
  defaultDirectory: string;
  modelCount: number;
}

type Request = {
  method: "listSessions" | "disposeSession";
  params: { channel: string; limit?: number; cursor?: string };
};

function parseHealth(value: unknown): Health | undefined {
  if (
    !isRecord(value) ||
    !isRecord(value.serverInfo) ||
    value.serverInfo.name !== "pi-ahp" ||
    value.serverInfo.version !== AHP_VERSION ||
    value.protocolVersion !== "1.1.0" ||
    typeof value.defaultDirectory !== "string" ||
    !Array.isArray(value.snapshots)
  )
    return;
  const root: unknown = value.snapshots.find(
    (snapshot: unknown) => isRecord(snapshot) && snapshot.resource === ROOT_CHANNEL,
  );
  if (!isRecord(root) || !isRecord(root.state) || !Array.isArray(root.state.agents)) return;
  const agents: unknown[] = root.state.agents;
  return {
    defaultDirectory: value.defaultDirectory,
    modelCount: agents.reduce<number>(
      (n, agent) => n + (isRecord(agent) && Array.isArray(agent.models) ? agent.models.length : 0),
      0,
    ),
  };
}

function readFrame(data: RawData): unknown {
  const buffer = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
  return JSON.parse(buffer.toString("utf8"));
}

/**
 * Opens a connection, checks it's this pi-ahp version, sends at most one request and closes. A request is
 * never retried, since a dropped deletion may have happened.
 */
function exchange({ port, token, signal }: Listener, request?: Request) {
  signal?.throwIfAborted();
  if (!validPort(port) || !validToken(token))
    throw new PiError("Pi has an invalid listener port or connection token. Run Pi: Restart Host.");
  const endpoint = new URL(`ws://${LOOPBACK}:${port}`);
  endpoint.searchParams.set("tkn", token);
  const ws = new WebSocket(endpoint, { handshakeTimeout: 2500, maxPayload: 16 * 1024 * 1024 });
  return new Promise<{ health: Health; result?: unknown }>((resolve, reject) => {
    let health: Health | undefined;
    let finished = false;
    const deleting = request?.method === "disposeSession";
    const requestFailed = deleting
      ? "Couldn't confirm the deletion. Check the session list before trying again."
      : "Couldn't load Pi sessions. Try Pi: Restart Host.";
    let timer = setTimeout(() => finish(new PiError("Pi didn't answer in time.")), 5000);
    const cancel = () => finish(new PiError(health && deleting ? requestFailed : "Pi disconnected."));
    const disconnected = () => finish(new PiError(health ? requestFailed : "Couldn't reach Pi. Try Pi: Restart Host."));
    function finish(value: { health: Health; result?: unknown } | PiError) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      ws.terminate();
      if (value instanceof PiError) reject(value);
      else resolve(value);
    }
    function send(id: number, method: string, params: object) {
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }), (error) => {
        if (error) disconnected();
      });
    }
    ws.on("error", disconnected);
    ws.once("close", disconnected);
    ws.once("unexpected-response", (_request, response) => {
      response.destroy();
      finish(
        new PiError(
          response.statusCode === 401
            ? "Pi rejected the connection token. Try Pi: Restart Host."
            : "Pi couldn't connect on that port. Run Pi: Configure Ports.",
        ),
      );
    });
    ws.once("open", () =>
      send(1, "initialize", {
        channel: ROOT_CHANNEL,
        clientId: `pi-vscode-agent-${randomUUID()}`,
        clientInfo: { name: request ? "pi-vscode-agent-session-manager" : "pi-vscode-agent-probe" },
        protocolVersions: ["1.1.0"],
        initialSubscriptions: [ROOT_CHANNEL],
      }),
    );
    ws.on("message", (data) => {
      if (finished) return;
      try {
        const message = readFrame(data);
        if (!isRecord(message) || message.jsonrpc !== "2.0" || message.id !== (health ? 2 : 1)) return;
        if (Object.hasOwn(message, "error") || !Object.hasOwn(message, "result")) throw new Error();
        if (health) return finish({ health, result: message.result });
        health = parseHealth(message.result);
        if (!health) throw new Error();
        if (!request) return finish({ health });
        clearTimeout(timer);
        timer = setTimeout(() => finish(new PiError(requestFailed)), 15000);
        send(2, request.method, request.params);
      } catch {
        finish(new PiError(health ? requestFailed : "That port didn't answer as a Pi host. Try Pi: Restart Host."));
      }
    });
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}

export async function probe(listener: Listener) {
  return (await exchange(listener)).health;
}

export async function request(listener: Listener, request: Request) {
  return (await exchange(listener, request)).result;
}
