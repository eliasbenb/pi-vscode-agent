import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { COMMANDS, type Command } from "#/commands";

export type DashboardAction = Exclude<Command, "openDashboard"> | "openChat" | "openSettings";
export const actionLabel = (action: DashboardAction) =>
  action === "openChat" ? "Open Chat" : action === "openSettings" ? "Open VS Code Settings" : COMMANDS[action];

const button = (action: DashboardAction) =>
  `<button type="button" data-action="${action}" hidden>${actionLabel(action)}</button>`;

export function dashboardHtml(webview: vscode.Webview, assets: vscode.Uri) {
  const nonce = randomBytes(16).toString("base64url");
  const asset = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(assets, name)).toString();
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; form-action 'none'; img-src ${webview.cspSource}; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="${asset("dashboard.css")}">
  <title>Pi Dashboard</title>
</head>
<body>
<main>
  <header class="page-header">
    <div class="title">
      <img src="${asset("icon.png")}" width="40" height="40" alt="">
      <div>
        <h1>Pi Dashboard</h1>
        <p id="environment" class="secondary">Loading workspace…</p>
      </div>
    </div>
    ${button("openSettings")}
  </header>
  <p class="feedback" data-feedback-for="action" role="status"></p>

  <section aria-labelledby="host-heading">
    <header class="section-header">
      <h2 id="host-heading">Host status</h2>
      <span id="status-label" class="status" role="status">Loading</span>
    </header>
    <div class="row">
      <p id="status-detail" class="secondary"></p>
      <div class="actions" data-action-group hidden>
        ${button("openChat")}
        ${button("restartHost")}
      </div>
    </div>
    <p id="agents-warning" class="notice warning" hidden></p>
    <dl id="host-details" hidden></dl>
  </section>

  <section aria-labelledby="workspace-heading">
    <header class="section-header">
      <h2 id="workspace-heading">Workspace</h2>
    </header>
    <div class="row" data-action-group hidden>
      <div>
        <h3>VS Code integration</h3>
        <p class="secondary">Connect Pi to Chat and Agents, or configure its ports.</p>
      </div>
      <div class="actions">
        ${button("setUp")}
        ${button("setUpAgents")}
        ${button("configurePorts")}
      </div>
    </div>
    <div class="row">
      <div>
        <label for="auto-start">Start Pi on open</label>
        <p id="auto-start-hint" class="secondary">For this workspace, after Pi has been set up.</p>
      </div>
      <div class="control">
        <select id="auto-start" aria-describedby="auto-start-hint auto-start-feedback" disabled>
          <option id="auto-start-inherited" value="inherit">Use inherited setting</option>
          <option value="on">On</option>
          <option value="off">Off</option>
        </select>
        <p id="auto-start-feedback" class="feedback secondary" data-feedback-for="autoStart" role="status"></p>
      </div>
    </div>
  </section>

  <section aria-labelledby="profile-heading">
    <header class="section-header">
      <h2 id="profile-heading">Profile &amp; sign-in</h2>
    </header>
    <div class="row" data-action-group hidden>
      <div>
        <h3>Model providers</h3>
        <p class="secondary">Manage sign-ins for the providers Pi uses.</p>
      </div>
      <div class="actions">
        ${button("signIn")}
        ${button("signOut")}
      </div>
    </div>
    <form class="row" id="profile-form">
      <div>
        <label for="profile-directory">Profile directory</label>
        <p id="profile-hint" class="secondary">Use an absolute path on the machine running Pi. Leave blank for the managed profile.</p>
      </div>
      <div class="control">
        <div class="field-row">
          <input id="profile-directory" type="text" placeholder="Managed profile" aria-describedby="profile-hint profile-feedback profile-pending" spellcheck="false" autocomplete="off" disabled>
          <button id="save-profile" type="submit" disabled>Save</button>
        </div>
        <p id="profile-feedback" class="feedback secondary" data-feedback-for="profile" role="status"></p>
        <p id="profile-pending" class="feedback secondary" hidden>Restart the host to apply the saved profile.</p>
      </div>
    </form>
    <div class="row" data-action-group hidden>
      <div>
        <h3>Profile contents</h3>
        <p class="secondary">Edit settings or models, open the profile folder, or import an existing profile.</p>
      </div>
      <div class="actions">
        ${button("editProfile")}
        ${button("importProfile")}
      </div>
    </div>
  </section>

  <section aria-labelledby="maintenance-heading">
    <header class="section-header">
      <h2 id="maintenance-heading">Maintenance</h2>
    </header>
    <div class="row">
      <div>
        <h3>Troubleshooting</h3>
        <p class="secondary">View host diagnostics or reinstall the Pi runtime.</p>
      </div>
      <div class="actions">
        ${button("showDiagnostics")}
        ${button("reinstallRuntime")}
      </div>
    </div>
    <div class="row" data-action-group hidden>
      <div>
        <h3>Workspace cleanup</h3>
        <p class="secondary">Delete a saved chat or disconnect Pi from this workspace.</p>
      </div>
      <div class="actions">
        ${button("deleteSession")}
        ${button("disconnect")}
      </div>
    </div>
  </section>
</main>
<dialog id="profile-menu" aria-labelledby="profile-menu-heading" aria-describedby="profile-menu-location">
  <header class="profile-menu-header">
    <div>
      <h2 id="profile-menu-heading">${COMMANDS.editProfile}</h2>
      <p id="profile-menu-location" class="secondary"></p>
    </div>
    <button type="button" data-profile-edit="close">Cancel</button>
  </header>
  <div class="profile-menu-items">
    <button type="button" class="profile-menu-file" data-profile-edit="settings.json" autofocus>
      <span>settings.json</span>
      <span class="secondary">Default model, thinking level, and other Pi settings</span>
    </button>
    <button type="button" class="profile-menu-file" data-profile-edit="models.json">
      <span>models.json</span>
      <span class="secondary">Custom providers and models</span>
    </button>
    <hr>
    <button type="button" data-profile-edit="folder">
      <svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-linejoin="round">
        <path d="M1.5 12.5v-9h4l1.5 2h6.5v2m-12 5h11l2-5H3.5z"/>
      </svg>
      <span id="profile-menu-folder"></span>
    </button>
    <button type="button" data-profile-edit="switch">
      <svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">
        <path d="M2 5h11m-3-3 3 3-3 3m4 3H3m3-3-3 3 3 3"/>
      </svg>
      <span id="profile-menu-switch"></span>
    </button>
  </div>
</dialog>
<script nonce="${nonce}" src="${asset("dashboard.js")}"></script>
</body>
</html>`;
}
