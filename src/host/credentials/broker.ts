import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { join } from "node:path";
import { isRecord, LOOPBACK, PiError, validPort, validToken } from "#/common";
import {
  acceptChannel,
  connectChannel,
  newSecret,
  type BrokerEndpoint,
  type CredentialChannel,
} from "#/host/credentials/channel";
import { remoteCredentials, serveCredentials, type CredentialSource } from "#/host/credentials/source";
import { readJson } from "#/host/files";

export const BROKER_FILE = "broker.json";
const UNAVAILABLE = "Pi's managed credentials are unavailable. Run Pi: Restart Host.";
const CLIENT_WAIT = 30_000;

function deadline(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(CLIENT_WAIT);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function serveBroker() {
  const secrets = { window: newSecret(), runtime: newSecret() };
  const lifetime = new AbortController();
  const windows = new Set<CredentialSource>();
  const waiters = new Set<() => void>();
  const channels = new Set<CredentialChannel>();
  const server = createServer((socket) => {
    const channel = acceptChannel(socket, secrets, (role, client) => {
      if (role === "runtime") {
        serveCredentials(client, source);
      } else {
        const window = remoteCredentials(client);
        windows.add(window);
        void client.closed.then(() => windows.delete(window));
        for (const wake of waiters) wake();
      }
    });
    channels.add(channel);
    void channel.closed.then(() => channels.delete(channel));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, LOOPBACK, resolve));
  server.unref();
  const address = server.address();
  if (!isRecord(address) || !validPort(address.port)) throw new Error("The credential broker didn't bind");

  async function window(signal: AbortSignal) {
    const wait = deadline(AbortSignal.any([signal, lifetime.signal]));
    for (;;) {
      signal.throwIfAborted();
      lifetime.signal.throwIfAborted();
      const current = [...windows].at(-1);
      if (current) return current;
      if (wait.aborted) throw new PiError("Open a VS Code window for this Pi host to use its credentials");
      const arrival = Promise.withResolvers<void>();
      const wake = () => arrival.resolve();
      waiters.add(wake);
      wait.addEventListener("abort", wake, { once: true });
      await arrival.promise;
      wait.removeEventListener("abort", wake);
      waiters.delete(wake);
    }
  }

  const source = {
    async read(signal = lifetime.signal) {
      return (await window(signal)).read(signal);
    },
    async lock(signal = lifetime.signal) {
      return (await window(signal)).lock(signal);
    },
  } satisfies CredentialSource;

  return {
    endpoint: { port: address.port, secret: secrets.window, runtime: { id: randomUUID(), secret: secrets.runtime } },
    ...source,
    close() {
      lifetime.abort(new PiError(UNAVAILABLE));
      for (const channel of channels) channel.close();
      server.close();
    },
  };
}

export async function readBrokerEndpoint(directory: string): Promise<BrokerEndpoint | undefined> {
  const value = await readJson(join(directory, BROKER_FILE));
  if (isRecord(value) && validPort(value.port) && validToken(value.secret)) {
    return { port: value.port, secret: value.secret };
  }
}

export async function connectBroker(endpoint: BrokerEndpoint, source: CredentialSource, signal: AbortSignal) {
  const channel = await connectChannel(
    endpoint,
    "window",
    signal,
    "Couldn't reach Pi's credential channel. Run Pi: Restart Host.",
    (channel) => serveCredentials(channel, source),
  );
  return { closed: channel.closed, close: channel.close };
}

export type BrokerConnection = Awaited<ReturnType<typeof connectBroker>>;

export function runtimeCredentials(directory: string, instance: string) {
  async function connect(signal: AbortSignal) {
    const endpoint = await readJson(join(directory, BROKER_FILE));
    if (!isRecord(endpoint) || !validPort(endpoint.port)) throw new PiError(UNAVAILABLE);
    const { runtime } = endpoint;
    if (!isRecord(runtime) || runtime.id !== instance || !validToken(runtime.secret)) throw new PiError(UNAVAILABLE);
    return connectChannel({ port: endpoint.port, secret: runtime.secret }, "runtime", signal, UNAVAILABLE);
  }

  async function whileConnected<T>(channel: CredentialChannel, signal: AbortSignal, work: () => Promise<T>) {
    signal.throwIfAborted();
    signal.addEventListener("abort", channel.close, { once: true });
    try {
      return await work();
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    } finally {
      signal.removeEventListener("abort", channel.close);
    }
  }

  return {
    async read(signal?: AbortSignal) {
      const wait = deadline(signal);
      const channel = await connect(wait);
      try {
        return await remoteCredentials(channel).read(wait);
      } finally {
        channel.close();
      }
    },
    async lock(signal?: AbortSignal) {
      const wait = deadline(signal);
      const channel = await connect(wait);
      try {
        const credentials = await whileConnected(channel, wait, () => remoteCredentials(channel).lock(wait));
        return {
          text: credentials.text,
          async commit(next?: string) {
            try {
              await whileConnected(channel, deadline(), () => credentials.commit(next));
            } finally {
              channel.close();
            }
          },
        };
      } catch (error) {
        channel.close();
        throw error;
      }
    },
  } satisfies CredentialSource;
}
