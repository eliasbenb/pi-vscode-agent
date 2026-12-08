import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AHP_NOT_FOUND, PROJECT_HOST_ROUTING } from "#/ahp/protocol";
import { isRecord, pathKey } from "#/common";

const ROUTING_ERROR = "That folder is outside this host's project. Choose the Pi host for that folder.";
const AGENTS_CLIENT = "vscode-agents-window";
const EDITOR_CLIENT = "vscode-editor-window";
type Client = typeof EDITOR_CLIENT | typeof AGENTS_CLIENT;

type MessageHandler = (message: unknown) => void;
interface Transport {
  send: MessageHandler;
  onMessage(handler: MessageHandler): void;
  onClose(handler: () => void): void;
  close(): void;
}

interface CataloguePage {
  items: { workingDirectories?: unknown[] }[];
  nextCursor?: string;
}

export interface Catalogue {
  findSessionFile(id: string): Promise<string | undefined>;
  list(limit?: number, cursor?: string, live?: () => unknown[]): Promise<CataloguePage>;
}

const REMOTE_URI = /^vscode-remote:\/\/([^/?#]*)(\/[^?#]*)?$/i;
const ATTACHED_MESSAGE_ACTIONS = new Set(["chat/turnStarted", "chat/pendingMessageSet"]);

/**
 * A registered host can receive the window's `vscode-remote:` URIs as-is. Translate only URIs from
 * this host's remote authority.
 */
function toHostFileUri(uri: unknown, authority: string) {
  const match = typeof uri === "string" ? REMOTE_URI.exec(uri) : null;
  if (!match?.[2]) return uri;
  try {
    if (decodeURIComponent(match[1]!).toLowerCase() !== authority.toLowerCase()) return uri;
  } catch {
    return uri;
  }
  return `file://${match[2]}`;
}

function translateAttachments(message: Record<string, unknown>, authority: string | undefined) {
  const params = message.params;
  const action = isRecord(params) ? params.action : undefined;
  if (!authority || !isRecord(params) || !isRecord(action)) return message;
  const turn = action.message;
  if (!ATTACHED_MESSAGE_ACTIONS.has(String(action.type)) || !isRecord(turn) || !Array.isArray(turn.attachments))
    return message;
  const attachments = turn.attachments.map((attachment: unknown) =>
    isRecord(attachment) && attachment.type === "resource"
      ? { ...attachment, uri: toHostFileUri(attachment.uri, authority) }
      : attachment,
  );
  return { ...message, params: { ...params, action: { ...action, message: { ...turn, attachments } } } };
}

/** Authorize navigation to this project, not filesystem access by Pi's tools. */
export function projectGuard(cwd: string, remote: boolean, hasLease: () => boolean, authority?: string) {
  const root = realpathSync(cwd);
  const key = pathKey(root);
  const identity = statSync(root);
  const canonical = pathToFileURL(root).href;
  const clients = new Map<string, Client | undefined>();

  function sameRoot(path: unknown, exact = false) {
    if (typeof path !== "string" || !isAbsolute(path) || (exact && pathKey(path) !== key)) return false;
    try {
      const candidate = statSync(path);
      return candidate.dev === identity.dev && candidate.ino === identity.ino && pathKey(realpathSync(path)) === key;
    } catch {
      return false;
    }
  }

  function matchesUri(value: unknown, exact = false) {
    if (typeof value !== "string") return false;
    try {
      const uri = new URL(value);
      return (
        uri.protocol === "file:" &&
        !uri.search &&
        !uri.hash &&
        !uri.username &&
        !uri.password &&
        sameRoot(fileURLToPath(uri), exact)
      );
    } catch {
      return false;
    }
  }

  function wrap(transport: Transport): Transport {
    let client: Client | undefined;
    // The same root can arrive as a file URI or as an explicit remote folder from VS Code.
    const matchesSessionRoot = (uri: unknown) =>
      matchesUri(remote && client && authority ? toHostFileUri(uri, authority) : uri);
    const refuse = (request: Record<string, unknown>, note = ROUTING_ERROR, code = -32602) => {
      if (Object.hasOwn(request, "id"))
        transport.send({ jsonrpc: "2.0", id: request.id, error: { code, message: note } });
      else transport.close();
    };
    return {
      close: () => transport.close(),
      onClose: (cb) => transport.onClose(cb),
      send(message) {
        // This marker is only emitted by a live guarded transport. Never trust a bare pi-ahp handshake.
        if (
          isRecord(message) &&
          isRecord(message.result) &&
          typeof message.result.protocolVersion === "string" &&
          message.result.defaultDirectory === canonical
        ) {
          const meta = isRecord(message.result._meta) ? message.result._meta : {};
          message = {
            ...message,
            result: { ...message.result, _meta: { ...meta, [PROJECT_HOST_ROUTING]: true } },
          };
        }
        transport.send(message);
      },
      onMessage(handler) {
        transport.onMessage((message) => {
          if (!isRecord(message)) return;
          if (!sameRoot(root) || !hasLease())
            return refuse(message, "This Pi host is no longer running for that folder. Try Pi: Restart Host.");
          const params = isRecord(message.params) ? message.params : {};
          const method = message.method;
          const clientId = typeof params.clientId === "string" ? params.clientId : undefined;
          if (method === "initialize") {
            const name = isRecord(params.clientInfo) ? params.clientInfo.name : undefined;
            client = name === EDITOR_CLIENT || name === AGENTS_CLIENT ? name : undefined;
            if (clientId) {
              clients.set(clientId, client);
              if (clients.size > 1024) {
                const first = clients.keys().next().value;
                if (first !== undefined) clients.delete(first);
              }
            }
          } else if (method === "reconnect") {
            client = clientId ? clients.get(clientId) : undefined;
            // VS Code can reconnect before it ever sent initialize. Unlike pi-ahp's default snapshot
            // recovery, NotFound makes it send initialize with clientInfo on this same connection.
            if (clientId && !clients.has(clientId))
              return refuse(
                message,
                "Pi doesn't recognize this connection. Send initialize to reconnect.",
                AHP_NOT_FOUND,
              );
          }
          if (method === "createSession") {
            const roots = params.workingDirectories;
            const omitted = roots === undefined || (Array.isArray(roots) && !roots.length);
            const matches = Array.isArray(roots) && roots.length === 1 && matchesSessionRoot(roots[0]);
            // Native Chat and Agents select a project by selecting its host. Stable
            // can omit the directory; supply this host's canonical root in that case.
            // Never override an explicit foreign, malformed, or multi-root request.
            if (!(client ? omitted || matches : !remote && matches)) return refuse(message);
            return handler({ ...message, params: { ...params, workingDirectories: [canonical] } });
          }
          if (method === "createTerminal") {
            if ((remote && client !== AGENTS_CLIENT) || !matchesUri(params.cwd)) return refuse(message);
            return handler({ ...message, params: { ...params, cwd: canonical } });
          }
          if (
            (method === "resolveSessionConfig" || method === "sessionConfigCompletions") &&
            params.workingDirectory !== undefined
          ) {
            if (!matchesSessionRoot(params.workingDirectory)) return refuse(message);
            return handler({ ...message, params: { ...params, workingDirectory: canonical } });
          }
          handler(method === "dispatchAction" ? translateAttachments(message, authority) : message);
        });
      },
    };
  }

  function scopeCatalogue(catalogue: Catalogue, storedDirectory: (path: string) => unknown) {
    const find = catalogue.findSessionFile.bind(catalogue);
    const list = catalogue.list.bind(catalogue);
    catalogue.findSessionFile = async (id) => {
      const file = await find(id);
      try {
        // Check the saved cwd before hydration, not Pi's lossy directory key or a session ID.
        if (file && sameRoot(storedDirectory(file), true)) return file;
      } catch {
        /* Unreadable sessions cannot be hydrated. */
      }
    };
    catalogue.list = async (limit, cursor, live) => {
      const items: CataloguePage["items"] = [];
      const desired = Math.min(
        Math.max(1, typeof limit === "number" && Number.isFinite(limit) ? Math.trunc(limit) : 30),
        100,
      );
      // Stable reads one page; fill it with this project's sessions.
      for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
        const page = await list(desired - items.length, cursor, live);
        items.push(
          ...page.items.filter(
            (item) => item.workingDirectories?.length === 1 && matchesUri(item.workingDirectories[0], true),
          ),
        );
        if (!page.nextCursor || page.nextCursor === cursor || items.length >= desired) return { ...page, items };
        cursor = page.nextCursor;
      }
      return { items, nextCursor: cursor };
    };
  }

  return { wrap, scopeCatalogue, alive: () => sameRoot(root) };
}
