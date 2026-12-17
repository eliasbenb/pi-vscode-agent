import * as vscode from "vscode";
import { nodeOnPath } from "#/host/node";
import { type WorkspaceHost } from "#/host/workspace-host";

interface PiTerminal {
  node: string;
  cli: string;
  profile: string;
  workspace: WorkspaceHost;
}

/**
 * Runs Pi in a terminal on Chat's profile and the workspace's chats, so either can continue the other's
 * conversations. Returns the subscription that calls `onClosed` when the terminal closes.
 */
export function openPiTerminal({ node, cli, profile, workspace }: PiTerminal, onClosed: () => void) {
  const terminal = vscode.window.createTerminal({
    name: "Pi",
    cwd: workspace.cwd,
    shellPath: node,
    shellArgs: [cli],
    env: {
      ...nodeOnPath(node),
      NODE_OPTIONS: null,
      NODE_PATH: null,
      PI_CODING_AGENT_DIR: profile,
      PI_CODING_AGENT_SESSION_DIR: workspace.sessions,
    },
  });
  const subscription = vscode.window.onDidCloseTerminal((closed) => {
    if (closed !== terminal) return;
    subscription.dispose();
    onClosed();
  });
  terminal.show();
  return subscription;
}
