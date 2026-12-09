import * as vscode from "vscode";
import { parsePort, PiError } from "#/common";
import {
  checkPrivateForwarding,
  directEndpoint,
  FORWARDING_SETTING,
  resolveForwardedEndpoint,
  type EditorEndpoint,
} from "#/vscode/forwarding";

export type Forwarding = "automatic" | "manual";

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

async function askForwardedPort(port: number, previous: number | undefined, signal: AbortSignal) {
  const forwarded = await askPort(
    {
      title: `Pi port ${port}`,
      prompt: `Forward port ${port} in the Ports view, keep it private, then enter the port shown in Forwarded Address.`,
      value: previous?.toString(),
    },
    signal,
  );
  return forwarded === undefined ? undefined : directEndpoint(forwarded, "manual");
}

/**
 * How VS Code on the person's computer reaches Pi's `port`. Without a `forwarding` choice, a remote uses the
 * person's `saved` forward if there is one, or else VS Code's.
 */
export async function editorEndpoint(
  port: number,
  options: { forwarding?: Forwarding; saved?: number; interactive: boolean },
  signal: AbortSignal,
): Promise<EditorEndpoint | undefined> {
  if (!vscode.env.remoteName) return directEndpoint(port, "direct");
  if (options.forwarding === "manual") return askForwardedPort(port, options.saved, signal);
  if (!options.forwarding && options.saved) return directEndpoint(options.saved, "manual");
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
  return askForwardedPort(port, options.saved, signal);
}
