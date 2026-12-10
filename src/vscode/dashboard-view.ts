import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { COMMANDS, type Command } from "#/commands";

export type DashboardAction = Exclude<Command, "openDashboard"> | "openChat" | "openSettings";
export const actionLabel = (action: DashboardAction) =>
  action === "openChat" ? "Open Chat" : action === "openSettings" ? "Open VS Code Settings" : COMMANDS[action];

const button = (action: DashboardAction, style = "") =>
  `<button type="button" class="${style}" data-action="${action}" hidden>${actionLabel(action)}</button>`;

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
  <header class="title">
    <img src="${asset("icon.png")}" width="36" height="36" alt="">
    <div>
      <h1>Pi Dashboard</h1>
      <p id="environment" class="secondary">Loading workspace…</p>
    </div>
  </header>

  <section aria-labelledby="host-heading">
    <div class="section-heading">
      <h2 id="host-heading">Host status</h2>
      <span id="status-label" role="status">Loading</span>
    </div>
    <p id="status-detail" class="secondary"></p>
    <dl id="host-details" hidden></dl>
    <p id="agents-warning" class="warning" hidden></p>
    <div class="actions" id="host-actions" hidden>
      <button id="primary-action" type="button" class="primary" hidden></button>
      ${button("restartHost")}
      ${button("showDiagnostics")}
    </div>
  </section>

  <section aria-labelledby="settings-heading">
    <div class="section-heading">
      <h2 id="settings-heading">Settings</h2>
      ${button("openSettings", "text-button")}
    </div>
    <fieldset id="settings-fields" disabled>
      <div class="setting">
        <label for="auto-start">Start Pi on open</label>
        <p id="auto-start-hint" class="secondary">For this workspace, after Pi has been set up.</p>
        <select id="auto-start" aria-describedby="auto-start-hint">
          <option id="auto-start-inherited" value="inherit">Use inherited setting</option>
          <option value="on">On</option>
          <option value="off">Off</option>
        </select>
      </div>
      <form class="setting" id="profile-form">
        <label for="profile-directory">Profile directory</label>
        <p id="profile-hint" class="secondary">Use an absolute path on the machine running Pi, or leave blank for the managed profile.</p>
        <div class="field-row">
          <input id="profile-directory" type="text" placeholder="Managed profile" aria-describedby="profile-hint profile-pending" spellcheck="false" autocomplete="off">
          <button id="save-profile" type="submit" disabled>Save</button>
        </div>
        <p id="profile-pending" class="secondary" hidden>Restart the host to apply the saved profile.</p>
      </form>
    </fieldset>
    <p id="feedback" class="feedback secondary" role="status" hidden></p>
  </section>

  <section aria-labelledby="actions-heading">
    <h2 id="actions-heading">Actions</h2>
    <div class="actions" id="common-actions" hidden>
      ${button("signIn")}
      ${button("editProfile")}
      ${button("configurePorts")}
      ${button("setUpAgents")}
    </div>
    <details id="maintenance" hidden>
      <summary>Maintenance</summary>
      <div class="actions">
        ${button("importProfile")}
        ${button("signOut")}
        ${button("deleteSession")}
        ${button("reinstallRuntime")}
        ${button("disconnect")}
      </div>
    </details>
  </section>
</main>
<script nonce="${nonce}" src="${asset("dashboard.js")}"></script>
</body>
</html>`;
}
