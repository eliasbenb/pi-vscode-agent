import * as vscode from "vscode";
import { parsePort, PiError } from "#/common";
import {
  checkPrivateForwarding,
  directEndpoint,
  FORWARDING_SETTING,
  resolveForwardedEndpoint,
} from "#/connection/forwarding";

export class ForwardingUnavailable extends PiError {}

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
      title: `Forward Pi's workspace port ${port}`,
      prompt: `Use Ports: Forward a Port for ${port}. Keep it Private and on localhost. Enter the port shown in Forwarded Address.`,
      value: previous?.toString(),
    },
    signal,
  );
}

export async function resolveEditorEndpoint(port: number, manualPort: number | undefined, signal: AbortSignal) {
  if (!vscode.env.remoteName) return directEndpoint(port, "direct");
  if (manualPort) return directEndpoint(manualPort, "manual");
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "Resolving Pi's editor port" },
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
