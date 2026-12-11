import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { COMMANDS, type Command } from "#/commands";

const EXTRA_ACTION_LABELS = {
  openChat: "Open Chat",
  openSettings: "Open VS Code Settings",
  chooseProfileFolder: "Choose Folder...",
  revealManagedProfile: "Reveal Managed Profile",
  openHostProfile: "Open Host Profile",
} as const;

const ACTION_LABELS = { ...COMMANDS, ...EXTRA_ACTION_LABELS, importProfile: "Import from Host..." };
export type DashboardAction = Exclude<Command, "openDashboard" | "editProfile"> | keyof typeof EXTRA_ACTION_LABELS;
export const actionLabel = (action: DashboardAction) => ACTION_LABELS[action];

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
      <h2 id="profile-heading" tabindex="-1">Profile</h2>
      <span id="profile-mode" class="status" hidden></span>
    </header>
    <div class="row" data-action-group hidden>
      <div>
        <h3>Model providers</h3>
        <p id="profile-credentials" class="secondary"></p>
      </div>
      <div class="actions">
        ${button("signIn")}
        ${button("signOut")}
      </div>
    </div>
    <div id="profile-editor" role="group" aria-label="${COMMANDS.editProfile}" hidden>
      <form class="row" id="profile-form">
        <div>
          <label for="profile-directory">Profile directory</label>
          <p id="profile-hint" class="secondary">Enter an absolute path on this host, or leave it blank to use the managed profile.</p>
        </div>
        <div class="control">
          <div class="field-row">
            <input id="profile-directory" type="text" placeholder="Use managed profile" aria-describedby="profile-hint profile-feedback profile-pending" spellcheck="false" autocomplete="off" disabled>
            ${button("chooseProfileFolder")}
            <button id="save-profile" type="submit" disabled>Save</button>
          </div>
          <p id="profile-feedback" class="feedback secondary" data-feedback-for="profile" role="status"></p>
          <p id="profile-pending" class="feedback secondary" hidden>Restart the host to apply the saved profile.</p>
        </div>
      </form>
      <div class="row">
        <div>
          <h3>Managed profile</h3>
          <p class="secondary">Open the original on your desktop, or import settings, models, and sign-ins from this host.</p>
        </div>
        <div class="actions">
          ${button("revealManagedProfile")}
          ${button("importProfile")}
        </div>
      </div>
      <div class="row">
        <div>
          <h3>Host profile</h3>
          <p id="host-profile-hint" class="secondary"></p>
        </div>
        <div class="actions">
          ${button("openHostProfile")}
        </div>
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
<script nonce="${nonce}" src="${asset("dashboard.js")}"></script>
</body>
</html>`;
}
