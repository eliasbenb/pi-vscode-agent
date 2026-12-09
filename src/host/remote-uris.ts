import { isRecord } from "#/common";

type MessageHandler = (message: unknown) => void;
export interface Transport {
  send: MessageHandler;
  onMessage(handler: MessageHandler): void;
  onClose(handler: () => void): void;
  close(): void;
}

const REMOTE_URI = /^vscode-remote:\/\/[^/?#]+(\/[^?#]*)$/i;
const ATTACHING_ACTIONS = new Set(["chat/turnStarted", "chat/pendingMessageSet"]);

/**
 * Chat in a remote window names files with `vscode-remote://<authority>/path`, which is `file:///path` where Pi
 * runs. Any authority will do: only this workspace's window lists the host.
 */
function toFileUri(uri: unknown) {
  const path = typeof uri === "string" ? REMOTE_URI.exec(uri)?.[1] : undefined;
  return path ? `file://${path}` : uri;
}

function withAttachments(action: Record<string, unknown>) {
  const message = action.message;
  if (!ATTACHING_ACTIONS.has(String(action.type)) || !isRecord(message) || !Array.isArray(message.attachments))
    return action;
  const attachments = message.attachments.map((attachment: unknown) =>
    isRecord(attachment) && attachment.type === "resource"
      ? { ...attachment, uri: toFileUri(attachment.uri) }
      : attachment,
  );
  return { ...action, message: { ...message, attachments } };
}

/** Rewrites the `vscode-remote:` URIs that Pi reads as paths. */
export function translateRemoteUris(message: unknown): unknown {
  if (!isRecord(message) || !isRecord(message.params)) return message;
  const params = message.params;
  const changed = (changes: Record<string, unknown>) => ({ ...message, params: { ...params, ...changes } });
  switch (message.method) {
    case "createSession":
      return Array.isArray(params.workingDirectories)
        ? changed({ workingDirectories: params.workingDirectories.map(toFileUri) })
        : message;
    case "resolveSessionConfig":
    case "sessionConfigCompletions":
      return "workingDirectory" in params ? changed({ workingDirectory: toFileUri(params.workingDirectory) }) : message;
    case "createTerminal":
      return "cwd" in params ? changed({ cwd: toFileUri(params.cwd) }) : message;
    case "dispatchAction":
      return isRecord(params.action) ? changed({ action: withAttachments(params.action) }) : message;
    default:
      return message;
  }
}

export function remoteTransport(transport: Transport): Transport {
  return {
    send: (message) => transport.send(message),
    close: () => transport.close(),
    onClose: (handler) => transport.onClose(handler),
    onMessage: (handler) => transport.onMessage((message) => handler(translateRemoteUris(message))),
  };
}
