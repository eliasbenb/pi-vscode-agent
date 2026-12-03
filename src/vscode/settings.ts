import * as vscode from "vscode";
import { PiError } from "#/common";
import { ENABLED_KEY, HOSTS_KEY, readJournal, SettingsRegistration, SYNC_KEY } from "#/connection/registration";

const UPDATE = vscode.ConfigurationTarget.Global;
export const DISABLE_AI_KEY = "chat.disableAIFeatures";

export function checkTrust() {
  if (!vscode.workspace.isTrusted) throw new PiError("Trust the workspace before running Pi.");
}

function inspect(key: string) {
  // VS Code 1.149 exposes local and remote values separately; globalValue can be remote.
  return vscode.workspace.getConfiguration().inspect<unknown>(key) as
    | (ReturnType<vscode.WorkspaceConfiguration["inspect"]> & {
        globalRemoteValue?: unknown;
        globalLocalValue?: unknown;
      })
    | undefined;
}

export function userArray(key: string): unknown[] {
  const info = inspect(key);
  // The Settings Sync preference has application scope, shared across profiles.
  const split = vscode.env.remoteName && key !== SYNC_KEY;
  if (split && info?.globalValue !== undefined && !Object.hasOwn(info, "globalLocalValue")) {
    throw new PiError("This VS Code build doesn't expose local User Settings separately. Use manual setup.");
  }
  const value = split ? info?.globalLocalValue : info?.globalValue;
  if (value === undefined) return [];
  if (!Array.isArray(value))
    throw new PiError(`${key} must be an array in User Settings. Correct it before restarting Pi.`);
  return value;
}

export function hostListExcludedFromSync(key: string) {
  const current = userArray(SYNC_KEY);
  return current.includes(key) && !current.includes(`-${key}`);
}

export async function excludeHostListFromSync(key: string) {
  checkTrust();
  if (!Array.isArray(inspect(SYNC_KEY)?.defaultValue))
    throw new PiError(
      "This VS Code build doesn't let Pi exclude the host list from Settings Sync. No token was shared.",
    );
  if (!hostListExcludedFromSync(key)) {
    const current = userArray(SYNC_KEY).filter((entry) => entry !== key && entry !== `-${key}`);
    await vscode.workspace.getConfiguration().update(SYNC_KEY, [...current, key], UPDATE);
  }
  if (!hostListExcludedFromSync(key))
    throw new PiError("The host list's Settings Sync exclusion did not persist. No connection token was shared.");
}

export function checkChat() {
  checkTrust();
  const config = vscode.workspace.getConfiguration();
  const hosts = inspect(HOSTS_KEY);
  if (!Array.isArray(hosts?.defaultValue) || typeof inspect(ENABLED_KEY)?.defaultValue !== "boolean") {
    throw new PiError(
      "This VS Code build is missing the experimental Chat host settings. Update VS Code or see the manual setup guide.",
    );
  }
  if (!config.get<boolean>(ENABLED_KEY) || config.get<boolean>(DISABLE_AI_KEY)) {
    throw new PiError(
      "Chat or remote hosts are disabled. Check chat.remoteAgentHostsEnabled in User Settings or ask your administrator.",
    );
  }
  if (
    hosts.workspaceValue !== undefined ||
    hosts.workspaceFolderValue !== undefined ||
    hosts.globalRemoteValue !== undefined
  ) {
    throw new PiError(
      "Remote or Workspace Settings override chat.workspaceRemoteAgentHosts. Move those entries to local User Settings before connecting Pi.",
    );
  }
}

export function chatRegistration(secrets: vscode.SecretStorage, journalKey: string, guard: () => void) {
  return new SettingsRegistration(
    {
      read: () => userArray(HOSTS_KEY),
      write: (value, phase) => {
        checkTrust();
        // Global may write to a Remote override instead of the local array we read.
        if (inspect(HOSTS_KEY)?.globalRemoteValue !== undefined) {
          throw new PiError(
            "Remote User Settings override the local Chat host list. Remove the override and retry, or remove the Pi entry from local User Settings yourself.",
          );
        }
        if (phase === "register") {
          guard();
          if (!hostListExcludedFromSync(HOSTS_KEY))
            throw new PiError("The Chat host Settings Sync exclusion changed. Restart Pi to retry.");
        }
        return vscode.workspace.getConfiguration().update(HOSTS_KEY, value, UPDATE);
      },
      excludeFromSync: () => excludeHostListFromSync(HOSTS_KEY),
      checkAvailable: checkChat,
    },
    {
      read: async () => readJournal(await secrets.get(journalKey)),
      write: (entries) =>
        entries.length ? secrets.store(journalKey, JSON.stringify(entries)) : secrets.delete(journalKey),
    },
  );
}
