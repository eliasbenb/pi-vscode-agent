import { mkdir } from "node:fs/promises";
import * as vscode from "vscode";
import { PiError } from "#/common";
import { MANAGED_NODE_VERSION, ManagedNode } from "#/host/managed-node";
import { type NodeTools } from "#/host/node";
import { type Runtime } from "#/host/runtime";
import { assertRuntimeIdle, hostsRunning } from "#/host/workspace-host";

type SetupMode = "restore" | "start" | "reinstall";
type PackageAction = "reuse" | "install" | "reinstall";

export class RuntimeSetup {
  static async plan(runtime: Runtime, mode: SetupMode, signal: AbortSignal) {
    const packages = mode === "reinstall" ? "reinstall" : (await runtime.installed()) ? "reuse" : "install";
    if (packages !== "reuse" && mode === "restore") {
      throw new PiError("Pi's runtime isn't installed here. Run Pi: Restart Host to install it.");
    }
    await mkdir(runtime.storage, { recursive: true, mode: 0o700 });
    const system = await runtime.resolveNode(packages !== "reuse", signal);
    signal.throwIfAborted();
    const node = system ?? runtime.managedNode;
    if (!node || (node instanceof ManagedNode && !(await node.canInstall(signal)))) {
      throw new PiError(
        "Install Node.js 24 or later with npm on this host. Automatic Node.js setup isn't supported here.",
      );
    }
    if (!system && mode === "restore") {
      throw new PiError("Node.js is missing. Run Pi: Restart Host to install a private copy.");
    }
    const setup = new RuntimeSetup(runtime, node, packages, signal);
    if (packages === "reuse" && system) return setup;
    if (await setup.confirm()) return setup;
  }

  private constructor(
    private readonly runtime: Runtime,
    private readonly node: NodeTools | ManagedNode,
    private readonly packages: PackageAction,
    private readonly signal: AbortSignal,
  ) {}

  private async confirm() {
    const { packages, node } = this;
    const action = packages === "reinstall" ? "Reinstall" : "Install";
    const subject = packages === "reuse" ? "Node.js for Pi" : "Pi";
    const detail = [
      ...(packages === "reuse" ? [] : [`${this.runtime.label}\nInstall in: ${this.runtime.directory}`]),
      ...(node instanceof ManagedNode
        ? [
            `A private copy of Node.js ${MANAGED_NODE_VERSION} and npm will be downloaded from nodejs.org.\nInstall in: ${node.directory}\nThis won't change the system install or PATH.`,
          ]
        : []),
      packages === "reinstall"
        ? "Close or disconnect the other Pi windows before reinstalling."
        : "Other workspaces in this environment share this install.",
    ].join("\n\n");
    const answer = await vscode.window.showInformationMessage(
      `${action} ${subject} in ${vscode.env.remoteName ?? "this environment"}?`,
      { modal: true, detail },
      action,
    );
    return answer === action;
  }

  async prepare(stopHost: () => Promise<void>) {
    const { runtime, node, packages, signal: lifetime } = this;
    const managed = node instanceof ManagedNode;
    if (!managed && packages === "reuse") return node;
    const title = managed
      ? packages === "reuse"
        ? "Installing Node.js…"
        : "Installing Node.js and Pi…"
      : "Installing Pi…";
    return vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title, cancellable: true },
      async (_progress, cancellation) => {
        const cancel = new AbortController();
        const subscription = cancellation.onCancellationRequested(() => cancel.abort());
        if (cancellation.isCancellationRequested) cancel.abort();
        const signal = AbortSignal.any([lifetime, cancel.signal]);
        try {
          signal.throwIfAborted();
          return await runtime.withInstallation(signal, async (signal) => {
            const tools = managed ? await node.install(signal) : node;
            if (packages === "reuse" || (packages === "install" && (await runtime.installed()))) return tools;
            const beforeReplace = async () => {
              await stopHost();
              await assertRuntimeIdle(runtime);
            };
            await runtime.install(tools, signal, packages === "reinstall" ? beforeReplace : undefined);
            // Another window may still run Pi from an earlier version's runtime until it reloads.
            if (!(await hostsRunning(runtime))) await runtime.removeOthers();
            return tools;
          });
        } catch (error) {
          if (!cancel.signal.aborted || lifetime.aborted) throw error;
          return undefined;
        } finally {
          subscription.dispose();
        }
      },
    );
  }
}
