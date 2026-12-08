import { requestPi, ROOT_CHANNEL, type ProjectListener } from "#/ahp/client";
import { fileUriKey, isRecord, PiError } from "#/common";

export interface SavedPiSession {
  resource: string;
  title: string;
  modifiedAt?: string;
}

const SESSION_CHANNEL = /^ahp-session:\/[^/?#\s]+$/;

export async function listPiSessionPage(listener: ProjectListener, cursor?: string) {
  const result = await requestPi(listener, {
    method: "listSessions",
    params: { channel: ROOT_CHANNEL, limit: 50, cursor },
  });
  if (!isRecord(result) || !Array.isArray(result.items))
    throw new PiError("Pi returned an invalid session list. Run Pi: Restart Host and try again.");
  const cwd = fileUriKey(listener.directory);
  const items: SavedPiSession[] = [];
  for (const entry of result.items as unknown[]) {
    // Independently check the host's catalogue before offering a session for deletion.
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
export async function deletePiSession(listener: ProjectListener, session: SavedPiSession) {
  if (!SESSION_CHANNEL.test(session.resource))
    throw new PiError("Invalid Pi session. Select it again before deleting.");
  const result = await requestPi(listener, { method: "disposeSession", params: { channel: session.resource } });
  if (result !== null)
    throw new PiError("Pi returned an unexpected deletion response. Check the session list before retrying.");
}
