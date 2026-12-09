import * as vscode from "vscode";
import { parsePort, PiError } from "#/common";
import {
  checkPrivateForwarding,
  directEndpoint,
  FORWARDING_SETTING,
  resolveForwardedEndpoint,
  type EditorEndpoint,
} from "#/vscode/forwarding";

export type ForwardingPreference = "saved" | "automatic" | "manual";

export function checkForwarding() {
  if (vscode.env.remoteName)
    checkPrivateForwarding(vscode.workspace.getConfiguration().get<string>(FORWARDING_SETTING));
}

export async function askPort(options: vscode.InputBoxOptions, signal: AbortSignal) {
  signal.throwIfAborted();
  const cancellation = new vscode.CancellationTokenSource();
  const cancel = () => cancellation.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const answer = await vscode.window.showInputBox(
      { ...options, validateInput: (value) => (parsePort(value) ? undefined : "Enter a port number from 1 to 65535.") },
      cancellation.token,
    );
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

/**
 * How VS Code on the person's computer reaches Pi's `port`. A remote uses the person's own forward if they chose
 * one, or else VS Code's. `manual` is a forward the person already entered.
 */
export async function editorEndpoint(
  port: number,
  options: { preference: ForwardingPreference; saved?: number; manual?: number; interactive: boolean },
  signal: AbortSignal,
): Promise<EditorEndpoint | undefined> {
  if (!vscode.env.remoteName) return directEndpoint(port, "direct");
  const manual = async () => {
    const forwarded = options.manual ?? (await askForwardedPort(port, options.saved, signal));
    return forwarded === undefined ? undefined : directEndpoint(forwarded, "manual");
  };
  if (options.preference === "manual") return manual();
  if (options.preference === "saved" && options.saved) return directEndpoint(options.saved, "manual");
  const forwarded = await vscode.window.withProgress(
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
  if (forwarded) return forwarded;
  if (!options.interactive)
    throw new PiError(`VS Code couldn't restore a private forward for port ${port}. Run Pi: Configure Ports.`);
  return manual();
}
