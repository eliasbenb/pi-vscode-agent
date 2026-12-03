export const PI_AGENT_NAME = "Pi";
const PI_AGENT_DESCRIPTION = "Delegate tasks to Pi with eliasbenb/pi-vscode-agent.";

// Scope the branding shim to the pinned pi-ahp host without editing the installed package.
const source = `
import { realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const cli = pathToFileURL(realpathSync(process.argv[1]));
const host = new URL("../host/pi-host.js", cli).href;
const models = JSON.stringify(new URL("../pi/models.js", cli).href);
const branded = "data:text/javascript," + encodeURIComponent(\`
  export * from \${models};
  import { buildAgentInfo as original } from \${models};
  export function buildAgentInfo(...args) {
    return {
      ...original(...args),
      displayName: ${JSON.stringify(PI_AGENT_NAME)},
      description: ${JSON.stringify(PI_AGENT_DESCRIPTION)},
    };
  }
\`);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === host && specifier === "../pi/models.js") {
      return { url: branded, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

// Stdin ties the CLI to the extension host even if VS Code never calls deactivate.
process.stdin.resume();
process.stdin.on("end", () => { if (!process.emit("SIGTERM")) process.exit(0); });
`;

export const HOST_PRELOAD = `data:text/javascript,${encodeURIComponent(source)}`;
