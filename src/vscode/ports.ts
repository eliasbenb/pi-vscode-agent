import * as vscode from "vscode";
import { parsePort, PiError } from "#/common";
import {
  checkPrivateForwarding,
  directEndpoint,
  FORWARDING_SETTING,
  resolveForwardedEndpoint,
} from "#/connection/forwarding";

export class ForwardingUnavailable extends PiError {}
export type ForwardingPreference = "saved" | "automatic" | "manual";

export function checkForwarding() {
  if (vscode.env.remoteName) {
    checkPrivateForwarding(vscode.workspace.getConfiguration().get<string>(FORWARDING_SETTING));
  }
}

export function validatePort(value: string) {
  return parsePort(value) ? undefined : "Enter a port number from 1 to 65535.";
}

export async function askPort(options: vscode.InputBoxOptions, signal: AbortSignal) {
  signal.throwIfAborted();
  const cancellation = new vscode.CancellationTokenSource();
  const cancel = () => cancellation.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const answer = await vscode.window.showInputBox({ ...options, validateInput: validatePort }, cancellation.token);
    signal.throwIfAborted();
    return answer === undefined ? undefined : parsePort(answer);
  } finally {
    signal.removeEventListener("abort", cancel);
    cancellation.dispose();
  }
}

export function askForwardedPort(port: number, previous: number | undefined, signal: AbortSignal) {
  return askPort(
    {
      title: `Pi port ${port}`,
      prompt: `Forward port ${port} in the Ports view, keep it private, then enter the port shown in Forwarded Address.`,
      value: previous?.toString(),
    },
    signal,
  );
}

async function forward(port: number, signal: AbortSignal) {
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "Forwarding Pi's port…" },
    () => {
      checkForwarding();
      return resolveForwardedEndpoint(
        port,
        async (uri) => (await vscode.env.asExternalUri(vscode.Uri.parse(uri))).toString(),
        signal,
      );
    },
  );
}

export async function editorEndpoint(
  port: number,
  options: {
    preference: ForwardingPreference;
    saved?: number;
    manual?: number;
    restore: boolean;
  },
  signal: AbortSignal,
) {
  if (!vscode.env.remoteName) return directEndpoint(port, "direct");
  if (options.preference === "manual") {
    const selected = options.manual ?? (await askForwardedPort(port, options.saved, signal));
    return selected ? directEndpoint(selected, "manual") : undefined;
  }
  if (options.preference === "saved" && options.saved) return directEndpoint(options.saved, "manual");
  const endpoint = await forward(port, signal);
  if (endpoint) return endpoint;
  if (options.restore)
    throw new ForwardingUnavailable(
      `VS Code couldn't restore a private forward for port ${port}. Try Pi: Configure Port Forwarding.`,
    );
  const selected = await askForwardedPort(port, options.saved, signal);
  return selected ? directEndpoint(selected, "manual") : undefined;
}
