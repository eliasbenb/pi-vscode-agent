import { request, ROOT_CHANNEL, type Listener } from "#/ahp/client";
import { isRecord, PiError } from "#/common";

export interface SavedSession {
  resource: string;
  title: string;
  modifiedAt?: string;
}

const SESSION_CHANNEL = /^ahp-session:\/[^/?#\s]+$/;

export async function listSessions(listener: Listener, cursor?: string) {
  const result = await request(listener, {
    method: "listSessions",
    params: { channel: ROOT_CHANNEL, limit: 50, cursor },
  });
  if (!isRecord(result) || !Array.isArray(result.items))
    throw new PiError("Pi returned an invalid session list. Run Pi: Restart Host and try again.");
  const items: SavedSession[] = [];
  for (const entry of result.items as unknown[]) {
    if (!isRecord(entry) || entry.provider !== "pi" || typeof entry.resource !== "string") continue;
    if (!SESSION_CHANNEL.test(entry.resource)) continue;
    const title = typeof entry.title === "string" ? entry.title.replace(/\s+/g, " ").trim().slice(0, 160) : "";
    items.push({
      resource: entry.resource,
      title: title || "Untitled session",
      modifiedAt: typeof entry.modifiedAt === "string" ? entry.modifiedAt : undefined,
    });
  }
  return { items, nextCursor: typeof result.nextCursor === "string" ? result.nextCursor : undefined };
}

/** pi-ahp refuses deletions from VS Code's own Chat UI, so this is how a person deletes a session. */
export async function deleteSession(listener: Listener, session: SavedSession) {
  const result = await request(listener, { method: "disposeSession", params: { channel: session.resource } });
  if (result !== null)
    throw new PiError("Pi returned an unexpected deletion response. Check the session list before retrying.");
}
