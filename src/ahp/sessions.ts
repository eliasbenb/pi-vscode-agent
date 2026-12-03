import { requestPi, ROOT_CHANNEL } from "#/ahp/client";
import { fileUriKey, isRecord, PiError } from "#/common";

export interface SavedPiSession {
  resource: string;
  title: string;
  modifiedAt?: string;
}

type Listener = { port: number; token: string; directory: string; signal: AbortSignal };
const SESSION_CHANNEL = /^ahp-session:\/[^/?#\s]+$/;

export async function listPiSessionPage({ port, token, directory, signal }: Listener, cursor?: string) {
  const result = await requestPi(
    port,
    token,
    { method: "listSessions", params: { channel: ROOT_CHANNEL, limit: 50, cursor } },
    signal,
  );
  if (!isRecord(result) || !Array.isArray(result.items))
    throw new PiError("Pi returned an invalid session list. Restart Pi and try again.");
  const cwd = fileUriKey(directory);
  const items: SavedPiSession[] = [];
  for (const entry of result.items as unknown[]) {
    // Pi lists sessions for the whole profile; the delete picker is workspace-scoped.
    if (
      !cwd ||
      !isRecord(entry) ||
      entry.provider !== "pi" ||
      typeof entry.resource !== "string" ||
      !SESSION_CHANNEL.test(entry.resource) ||
      !Array.isArray(entry.workingDirectories) ||
      !entry.workingDirectories.some((uri: unknown) => fileUriKey(uri) === cwd)
    )
      continue;
    const title =
      typeof entry.title === "string" && entry.title.trim()
        ? entry.title.replace(/\s+/g, " ").trim().slice(0, 160)
        : "Untitled session";
    items.push({
      resource: entry.resource,
      title,
      modifiedAt: typeof entry.modifiedAt === "string" ? entry.modifiedAt : undefined,
    });
  }
  const nextCursor =
    typeof result.nextCursor === "string" && result.nextCursor !== cursor ? result.nextCursor : undefined;
  return { items, nextCursor };
}

// Call only after user confirmation, never during editor disposal.
export async function deletePiSession({ port, token, signal }: Listener, session: SavedPiSession) {
  if (!SESSION_CHANNEL.test(session.resource))
    throw new PiError("Invalid Pi session. Select it again before deleting.");
  const result = await requestPi(
    port,
    token,
    { method: "disposeSession", params: { channel: session.resource } },
    signal,
  );
  if (result !== null)
    throw new PiError("Pi returned an unexpected deletion response. Check the session list before retrying.");
}
