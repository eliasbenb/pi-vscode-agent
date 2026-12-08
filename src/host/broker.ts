import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { isRecord, LOOPBACK, PiError, validPort, validToken } from "#/common";

export const BROKER_FILE = "broker.json";
export const BROKER_ENV = "PI_VSCODE_CREDENTIALS";
const MAX_LINE = 4 * 1024 * 1024;
const CLIENT_WAIT = 30_000;
/** A host must commit within this time, well inside the desktop lock's lifetime. */
export const LOCK_HOLD = 20_000;

export interface BrokerEndpoint {
  port: number;
  secret: string;
}

export interface HeldCredentials {
  text: string | undefined;
  commit(next?: string): Promise<void>;
}

/** Where a window keeps the credentials (the extension's side of the broker). */
export interface CredentialSource {
  read(signal: AbortSignal): Promise<string | undefined>;
  lock(signal: AbortSignal): Promise<HeldCredentials>;
}

function receive(socket: Socket, onMessage: (message: unknown) => void) {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      try {
        onMessage(JSON.parse(line));
      } catch {
        socket.destroy();
        return;
      }
    }
    if (buffer.length > MAX_LINE) socket.destroy();
  });
}

const send = (socket: Socket, message: unknown) => {
  if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
};

const sameSecret = (value: unknown, secret: string) =>
  typeof value === "string" &&
  value.length === secret.length &&
  timingSafeEqual(Buffer.from(value), Buffer.from(secret));

const text = (value: unknown) => {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== "string") throw new Error("Credentials must be text");
  return value;
};

class Peer {
  private next = 0;
  private readonly pending = new Map<number, PromiseWithResolvers<unknown>>();
  constructor(readonly socket: Socket) {}

  request(method: string, params: Record<string, unknown> = {}) {
    const id = ++this.next;
    const reply = Promise.withResolvers<unknown>();
    this.pending.set(id, reply);
    send(this.socket, { id, method, params });
    if (this.socket.destroyed) this.fail();
    return reply.promise;
  }

  settle(message: unknown) {
    if (!isRecord(message) || typeof message.id !== "number") return;
    const reply = this.pending.get(message.id);
    this.pending.delete(message.id);
    if (typeof message.error === "string") reply?.reject(new Error(message.error));
    else reply?.resolve(message.result);
  }

  fail() {
    for (const reply of this.pending.values()) reply.reject(new Error("VS Code disconnected from Pi"));
    this.pending.clear();
  }
}

/** The host's side: credentials are requested from whichever VS Code window is attached. */
export async function serveBroker() {
  const secret = randomBytes(32).toString("base64url");
  const peers: Peer[] = [];
  const arrivals = new Set<() => void>();
  const server: Server = createServer((socket) => {
    let peer: Peer | undefined;
    const handshake = setTimeout(() => socket.destroy(), 5000);
    socket.on("error", () => {});
    socket.on("close", () => {
      clearTimeout(handshake);
      if (!peer) return;
      peers.splice(peers.indexOf(peer), 1);
      peer.fail();
    });
    receive(socket, (message) => {
      if (peer) return peer.settle(message);
      clearTimeout(handshake);
      if (!isRecord(message) || !sameSecret(message.secret, secret)) return socket.destroy();
      peers.push((peer = new Peer(socket)));
      for (const arrived of arrivals) arrived();
    });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, LOOPBACK, resolve));
  server.unref();
  const address = server.address();
  if (!isRecord(address) || !validPort(address.port)) throw new Error("The credential broker didn't bind");

  async function peer(signal?: AbortSignal) {
    const deadline = AbortSignal.timeout(CLIENT_WAIT);
    while (!peers.length) {
      signal?.throwIfAborted();
      if (deadline.aborted) throw new Error("Open a VS Code window for this Pi host to use its credentials");
      const arrived = Promise.withResolvers<void>();
      const stop = () => arrived.resolve();
      arrivals.add(stop);
      signal?.addEventListener("abort", stop, { once: true });
      deadline.addEventListener("abort", stop, { once: true });
      await arrived.promise;
      arrivals.delete(stop);
      signal?.removeEventListener("abort", stop);
      deadline.removeEventListener("abort", stop);
    }
    return peers.at(-1)!;
  }

  return {
    endpoint: { port: address.port, secret } satisfies BrokerEndpoint,
    async read(signal?: AbortSignal) {
      return text(await (await peer(signal)).request("read"));
    },
    async lock(signal?: AbortSignal): Promise<HeldCredentials> {
      const owner = await peer(signal);
      const granted = await owner.request("lock");
      if (!isRecord(granted) || typeof granted.lock !== "string")
        throw new Error("VS Code refused the credential lock");
      const commit = async (next?: string) => {
        await owner.request("commit", { lock: granted.lock, text: next ?? null });
      };
      if (signal?.aborted) {
        await commit().catch(() => {});
        signal.throwIfAborted();
      }
      return { text: text(granted.text), commit };
    },
    close: () => server.close(),
  };
}

export async function readBrokerEndpoint(directory: string): Promise<BrokerEndpoint | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(join(directory, BROKER_FILE), "utf8"));
    if (isRecord(value) && validPort(value.port) && validToken(value.secret))
      return { port: value.port, secret: value.secret };
  } catch {
    /* Not written yet, or being replaced. */
  }
}

/** The window's side: answer the host's credential requests from `source`. */
export async function connectBroker(endpoint: BrokerEndpoint, source: CredentialSource, signal: AbortSignal) {
  signal.throwIfAborted();
  const socket = createConnection({ host: LOOPBACK, port: endpoint.port });
  socket.on("error", () => {});
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  await Promise.race([
    new Promise<void>((resolve) => socket.once("connect", resolve)),
    closed.then(() => {
      throw new PiError("Couldn't reach Pi's credential channel. Run Pi: Restart Host.");
    }),
  ]);
  if (signal.aborted) {
    socket.destroy();
    signal.throwIfAborted();
  }
  const lifetime = new AbortController();
  const held = new Map<string, { credentials: HeldCredentials; expiry: ReturnType<typeof setTimeout> }>();
  const release = async (lock: string, next?: string) => {
    const entry = held.get(lock);
    if (!entry) throw new Error("The credential lock expired");
    held.delete(lock);
    clearTimeout(entry.expiry);
    await entry.credentials.commit(next);
  };
  void closed.then(async () => {
    lifetime.abort();
    await Promise.allSettled([...held.keys()].map((lock) => release(lock)));
  });
  send(socket, { secret: endpoint.secret });
  receive(socket, (message) => {
    if (!isRecord(message) || typeof message.id !== "number") return socket.destroy();
    const { id, method } = message;
    const params = isRecord(message.params) ? message.params : {};
    void (async () => {
      if (method === "read") return (await source.read(lifetime.signal)) ?? null;
      if (method === "lock") {
        const credentials = await source.lock(lifetime.signal);
        if (lifetime.signal.aborted) {
          await credentials.commit();
          lifetime.signal.throwIfAborted();
        }
        const lock = randomUUID();
        const expiry = setTimeout(() => void release(lock).catch(() => {}), LOCK_HOLD);
        held.set(lock, { credentials, expiry });
        return { lock, text: credentials.text ?? null };
      }
      if (method === "commit" && typeof params.lock === "string") {
        let next;
        try {
          next = text(params.text);
        } catch (error) {
          await release(params.lock);
          throw error;
        }
        await release(params.lock, next);
        return null;
      }
      throw new Error("Unknown credential request");
    })().then(
      (result) => send(socket, { id, result }),
      (error: unknown) => send(socket, { id, error: error instanceof Error ? error.message : "Credential error" }),
    );
  });
  return { closed, close: () => socket.destroy() };
}

export type BrokerConnection = Awaited<ReturnType<typeof connectBroker>>;
