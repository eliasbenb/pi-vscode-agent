import { randomUUID } from "node:crypto";
import WebSocket, { type RawData } from "ws";
import { isRecord, LOOPBACK, PiError, validPort, validToken } from "#/common";
import { AHP_VERSION } from "#/host/versions";

export const ROOT_CHANNEL = "ahp-root://";

export interface Health {
  defaultDirectory: string;
  modelCount: number;
}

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

type Exchange = { health: Health };

async function exchange(port: number, token: string, signal?: AbortSignal): Promise<Exchange> {
  signal?.throwIfAborted();
  if (!validPort(port) || !validToken(token))
    throw new PiError("Pi has an invalid listener port or connection token. Restart Pi to refresh the host.");
  const endpoint = new URL(`ws://${LOOPBACK}:${port}`);
  endpoint.searchParams.set("tkn", token);
  const ws = new WebSocket(endpoint, { handshakeTimeout: 2500, maxPayload: 16 * 1024 * 1024 });
  return new Promise((resolve, reject) => {
    let finished = false;
    const handshakeError =
      "The listener did not return the expected Pi AHP 1.1 handshake. Restart Pi or update the runtime.";
    const timer = setTimeout(() => finish(new PiError("Timed out waiting for the local Pi AHP handshake.")), 5000);
    const cancel = () => finish(new PiError("The Pi connection was cancelled."));
    const disconnected = () =>
      finish(
        new PiError(
          "The local Pi WebSocket could not be opened or closed unexpectedly. Run Pi: Restart Host to start it again.",
        ),
      );
    function finish(value: Exchange | PiError) {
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
            ? "Pi rejected the connection token. Restart Pi to refresh the listener and registration."
            : "The local listener did not accept an AHP WebSocket connection. Check the listener port.",
        ),
      );
    });
    ws.once("open", () =>
      send(1, "initialize", {
        channel: ROOT_CHANNEL,
        clientId: `pi-vscode-agent-${randomUUID()}`,
        clientInfo: { name: "pi-vscode-agent-probe" },
        protocolVersions: ["1.1.0"],
        initialSubscriptions: [ROOT_CHANNEL],
      }),
    );
    ws.on("message", (data) => {
      if (finished) return;
      try {
        const message = readFrame(data);
        if (!isRecord(message) || message.jsonrpc !== "2.0" || message.id !== 1) return;
        const health = parseHealth(message.result);
        if (!health || Object.hasOwn(message, "error")) throw new Error();
        finish({ health });
      } catch {
        finish(new PiError(handshakeError));
      }
    });
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}

export async function probe(port: number, token: string, signal?: AbortSignal) {
  return (await exchange(port, token, signal)).health;
}
