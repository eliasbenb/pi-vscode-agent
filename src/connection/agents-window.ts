import { parseLoopback, PiError, validToken } from "#/common";
import { type Host } from "#/connection/registration";

// Only the Agents window registers this setting. The editor can set its sync exclusion.
export const AGENTS_HOSTS_KEY = "chat.remoteAgentHosts";

export function agentsConnectionUrl(host: Host) {
  const endpoint = parseLoopback(host.address);
  if (!endpoint || !validToken(host.connectionToken)) {
    throw new PiError(
      "Pi needs a private loopback address and a valid connection token before it can be added to the Agents window.",
    );
  }
  const url = new URL(`ws://${endpoint.address}/`);
  // VS Code's Add Remote Agent Host UI extracts `tkn` into connectionToken.
  url.searchParams.set("tkn", host.connectionToken);
  return url.toString();
}
