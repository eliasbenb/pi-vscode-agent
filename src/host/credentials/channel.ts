import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { isRecord, LOOPBACK, PiError, validToken } from "#/common";

const MAX_LINE = 4 * 1024 * 1024;
const HANDSHAKE_TIMEOUT = 5000;

export type BrokerRole = "window" | "runtime";
export interface BrokerEndpoint {
  port: number;
  secret: string;
}
export type RequestHandler = (method: string, params: Record<string, unknown>) => unknown;

export const newSecret = () => randomBytes(32).toString("base64url");
const proof = (secret: string, sender: "client" | "server", challenge: string) =>
  createHmac("sha256", secret).update(`${sender}:${challenge}`).digest("base64url");
const matches = (answer: unknown, expected: string) =>
  validToken(answer) && timingSafeEqual(Buffer.from(answer), Buffer.from(expected));

export class CredentialChannel {
  readonly closed: Promise<void>;
  private readonly lifetime = new AbortController();
  readonly signal = this.lifetime.signal;
  handler?: RequestHandler;
  private next = 0;
  private readonly pending = new Map<number, PromiseWithResolvers<unknown>>();

  constructor(
    private readonly socket: Socket,
    private readonly unavailable: string,
  ) {
    this.closed = new Promise((resolve) => socket.once("close", resolve));
    socket.on("error", () => this.close());
    socket.once("close", () => {
      const error = new PiError(this.unavailable);
      this.lifetime.abort(error);
      for (const reply of this.pending.values()) reply.reject(error);
      this.pending.clear();
    });
    this.receive();
  }

  close = () => {
    this.socket.destroy();
  };

  async request(method: string, params: Record<string, unknown> = {}, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.socket.destroyed) throw new PiError(this.unavailable);
    const id = ++this.next;
    const reply = Promise.withResolvers<unknown>();
    const cancel = () => reply.reject(signal?.reason);
    this.pending.set(id, reply);
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      this.send({ id, method, params });
      return await reply.promise;
    } finally {
      this.pending.delete(id);
      signal?.removeEventListener("abort", cancel);
    }
  }

  private send(message: unknown) {
    if (!this.socket.destroyed) this.socket.write(`${JSON.stringify(message)}\n`);
  }

  private receive() {
    let buffer = "";
    this.socket.setEncoding("utf8");
    this.socket.on("data", (chunk: string) => {
      buffer += chunk;
      let end: number;
      while (!this.socket.destroyed && (end = buffer.indexOf("\n")) >= 0) {
        if (end > MAX_LINE) return this.close();
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          this.dispatch(JSON.parse(line));
        } catch {
          return this.close();
        }
      }
      if (buffer.length > MAX_LINE) this.close();
    });
  }

  private dispatch(message: unknown) {
    if (!isRecord(message) || typeof message.id !== "number") return this.close();
    const { id, method, params } = message;
    if (typeof method !== "string") {
      const reply = this.pending.get(id);
      if (typeof message.error === "string") reply?.reject(new Error(message.error));
      else reply?.resolve(message.result);
      return;
    }
    if (!this.handler || !isRecord(params)) return this.close();
    const handler = this.handler;
    void (async () => handler(method, params))().then(
      (result) => this.send({ id, result }),
      (error: unknown) => this.send({ id, error: error instanceof Error ? error.message : "Credential error" }),
    );
  }
}

export function acceptChannel(
  socket: Socket,
  secrets: Record<BrokerRole, string>,
  connected: (role: BrokerRole, channel: CredentialChannel) => void,
) {
  const channel = new CredentialChannel(socket, "Pi's credential client disconnected");
  const timeout = setTimeout(channel.close, HANDSHAKE_TIMEOUT);
  void channel.closed.then(() => clearTimeout(timeout));
  channel.handler = (method, { role, nonce }) => {
    if (method !== "hello" || (role !== "window" && role !== "runtime") || !validToken(nonce)) {
      channel.close();
      return;
    }
    const secret = secrets[role];
    const challenge = newSecret();
    channel.handler = (method, { answer }) => {
      if (method !== "authorize" || !matches(answer, proof(secret, "client", challenge))) {
        channel.close();
        return;
      }
      clearTimeout(timeout);
      channel.handler = undefined;
      connected(role, channel);
      return null;
    };
    return { challenge, answer: proof(secret, "server", nonce) };
  };
  return channel;
}

export async function connectChannel(
  endpoint: BrokerEndpoint,
  role: BrokerRole,
  signal: AbortSignal,
  unavailable: string,
  prepare?: (channel: CredentialChannel) => void,
) {
  signal.throwIfAborted();
  const socket = createConnection({ host: LOOPBACK, port: endpoint.port });
  const channel = new CredentialChannel(socket, unavailable);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(HANDSHAKE_TIMEOUT)]);
  deadline.addEventListener("abort", channel.close, { once: true });
  try {
    await Promise.race([
      new Promise<void>((resolve) => socket.once("connect", resolve)),
      channel.closed.then(() => {
        throw new PiError(unavailable);
      }),
    ]);
    const nonce = newSecret();
    const reply = await channel.request("hello", { role, nonce }, deadline);
    if (
      !isRecord(reply) ||
      !validToken(reply.challenge) ||
      !matches(reply.answer, proof(endpoint.secret, "server", nonce))
    ) {
      throw new PiError(unavailable);
    }
    prepare?.(channel);
    await channel.request("authorize", { answer: proof(endpoint.secret, "client", reply.challenge) }, deadline);
    return channel;
  } catch {
    channel.close();
    signal.throwIfAborted();
    throw new PiError(unavailable);
  } finally {
    deadline.removeEventListener("abort", channel.close);
  }
}
