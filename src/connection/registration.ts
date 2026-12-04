export const HOSTS_KEY = "chat.workspaceRemoteAgentHosts";
export const ENABLED_KEY = "chat.remoteAgentHostsEnabled";
export const SYNC_KEY = "settingsSync.ignoredSettings";

export interface Host {
  name: string;
  address: string;
  connectionToken: string;
}

export function endpointKey(value: string) {
  try {
    const url = new URL(value.includes("://") ? value : `ws://${value}`);
    const port = url.port || (url.protocol === "wss:" || url.protocol === "https:" ? "443" : "80");
    const host = ["localhost", "[::1]"].includes(url.hostname) ? "127.0.0.1" : url.hostname;
    return `${host}:${port}`;
  } catch {
    return value;
  }
}
