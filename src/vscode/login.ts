import * as vscode from "vscode";
import type { LoginProvider } from "#/host/runtime";

export async function chooseLogin(providers: LoginProvider[]) {
  const items: (vscode.QuickPickItem & { provider?: LoginProvider })[] = [{ label: "Open Pi and run /login myself" }];
  if (providers.length) {
    items.push({ label: "Providers", kind: vscode.QuickPickItemKind.Separator });
    for (const provider of providers) items.push({ label: provider.name, description: provider.id, provider });
  }
  const choice = await vscode.window.showQuickPick(items, {
    title: "Sign in to Pi",
    matchOnDescription: true,
    placeHolder: providers.length ? "Choose a provider" : "No providers found. Sign in from the Pi terminal.",
  });
  if (!choice) return;
  const provider = choice.provider;
  if (!provider) return { args: ["--no-session"], manual: true };

  const args = ["auth", "login", provider.id];
  if (!provider.oauth) args.push("--api-key");
  if (provider.oauth && provider.apiKey) {
    const method = await vscode.window.showQuickPick(
      [
        { label: "Sign in with an account", apiKey: false },
        { label: "Use an API key", apiKey: true },
      ],
      { title: `Sign in to ${provider.name}` },
    );
    if (!method) return;
    if (method.apiKey) args.push("--api-key");
  }
  return { args, manual: false };
}
