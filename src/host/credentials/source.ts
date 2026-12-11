import { randomUUID } from "node:crypto";
import { isRecord } from "#/common";
import { type CredentialChannel } from "#/host/credentials/channel";

// Release abandoned leases before the desktop storage lock expires.
const LEASE_TIMEOUT = 20_000;

export interface HeldCredentials {
  text: string | undefined;
  commit(next?: string): Promise<void>;
}

export interface CredentialSource {
  read(signal: AbortSignal): Promise<string | undefined>;
  lock(signal: AbortSignal): Promise<HeldCredentials>;
}

function credentialText(value: unknown) {
  if (value == null) return undefined;
  if (typeof value !== "string") throw new Error("Credentials must be text");
  return value;
}

export function serveCredentials(channel: CredentialChannel, source: CredentialSource) {
  const leases = new Map<string, { credentials: HeldCredentials; timer: ReturnType<typeof setTimeout> }>();
  const release = async (id: string, next?: string) => {
    const lease = leases.get(id);
    if (!lease) throw new Error("The credential lock expired");
    leases.delete(id);
    clearTimeout(lease.timer);
    await lease.credentials.commit(next);
  };
  void channel.closed.then(() => Promise.allSettled([...leases.keys()].map((id) => release(id))));
  channel.handler = async (method, params) => {
    const { signal } = channel;
    if (method === "read") return (await source.read(signal)) ?? null;
    if (method === "lock") {
      const credentials = await source.lock(signal);
      if (signal.aborted) {
        await credentials.commit();
        signal.throwIfAborted();
      }
      const id = randomUUID();
      const timer = setTimeout(() => void release(id).catch(() => {}), LEASE_TIMEOUT);
      leases.set(id, { credentials, timer });
      return { id, text: credentials.text ?? null };
    }
    if (method === "commit" && typeof params.id === "string") {
      let next: string | undefined;
      try {
        next = credentialText(params.text);
      } catch (error) {
        await release(params.id);
        throw error;
      }
      await release(params.id, next);
      return null;
    }
    throw new Error("Unknown credential request");
  };
}

export function remoteCredentials(channel: CredentialChannel): CredentialSource {
  return {
    async read(signal) {
      return credentialText(await channel.request("read", {}, signal));
    },
    async lock(signal) {
      signal.throwIfAborted();
      // Observe even a late grant so an abandoned lease never blocks the next refresh.
      const granted = await channel.request("lock");
      if (!isRecord(granted) || typeof granted.id !== "string") throw new Error("The credential lock was refused");
      const id = granted.id;
      const commit = async (next?: string) => {
        await channel.request("commit", { id, text: next ?? null });
      };
      if (signal.aborted) {
        await commit().catch(() => {});
        signal.throwIfAborted();
      }
      return { text: credentialText(granted.text), commit };
    },
  };
}
