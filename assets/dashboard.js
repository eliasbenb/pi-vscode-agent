/* global acquireVsCodeApi */
const vscode = acquireVsCodeApi();
const byId = (id) => document.getElementById(id);
const autoStart = byId("auto-start");
const profile = byId("profile-directory");
const save = byId("save-profile");
const actions = [...document.querySelectorAll("[data-action]")];
const actionLabels = new Map(actions.map((button) => [button, button.textContent]));
const groups = document.querySelectorAll("[data-action-group]");
const feedback = document.querySelectorAll("[data-feedback-for]");
const profileMenu = byId("profile-menu");
const profileActions = profileMenu.querySelectorAll("[data-profile-edit]");
let state;
let busy = true;

function updateControls() {
  autoStart.disabled = busy || !state?.canEditAutoStart;
  profile.disabled = busy || !state?.canEditProfile;
  save.disabled = profile.disabled || profile.value === state.profile;
  for (const button of actions) button.disabled = busy;
  for (const button of profileActions) button.disabled = busy;
}

function send(message) {
  if (busy) return;
  busy = true;
  updateControls();
  vscode.postMessage(message);
}

for (const button of actions) {
  button.addEventListener("click", () => send({ type: "action", action: button.dataset.action }));
}
for (const button of profileActions) {
  button.addEventListener("click", () => send({ type: "profileMenu", action: button.dataset.profileEdit }));
}
profileMenu.addEventListener("cancel", (event) => {
  event.preventDefault();
  send({ type: "profileMenu", action: "close" });
});
autoStart.addEventListener("change", () => send({ type: "autoStart", value: autoStart.value }));
profile.addEventListener("input", updateControls);
byId("profile-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!save.disabled) send({ type: "profile", value: profile.value });
});

function renderProfileMenu(menu) {
  if (!menu) {
    if (profileMenu.open) profileMenu.close();
    return;
  }
  byId("profile-menu-location").textContent = menu.location;
  byId("profile-menu-folder").textContent = menu.folder;
  byId("profile-menu-switch").textContent = menu.switch;
  if (!busy && !profileMenu.open) profileMenu.showModal();
}

function setNotice(id, text) {
  const element = byId(id);
  element.hidden = !text;
  element.textContent = text ?? "";
}

window.addEventListener("message", ({ data }) => {
  if (data?.type !== "state") return;
  // Don't overwrite a directory someone is typing during an unrelated host update.
  if (!state || profile.value === state.profile || profile.value.trim() === data.profile) profile.value = data.profile;
  state = data;
  busy = state.busy;
  byId("environment").textContent = state.environment;
  const label = byId("status-label");
  label.textContent = state.label;
  label.classList.toggle("warning", state.warning);
  byId("status-detail").textContent = state.detail;
  const details = byId("host-details");
  details.replaceChildren();
  details.hidden = state.details.length === 0;
  for (const [key, value] of state.details) {
    const term = document.createElement("dt");
    const description = document.createElement("dd");
    term.textContent = key;
    description.textContent = value;
    const item = document.createElement("div");
    item.append(term, description);
    details.append(item);
  }
  setNotice("agents-warning", state.agentsWarning);
  for (const button of actions) {
    const action = button.dataset.action;
    const primary = state.primary?.action === action;
    button.hidden = !state.actions.includes(action);
    button.classList.toggle("primary", primary);
    const text = primary ? state.primary.label : actionLabels.get(button);
    if (button.textContent !== text) button.textContent = text;
  }
  for (const group of groups) group.hidden = !group.querySelector("button:not([hidden])");
  autoStart.value = state.autoStart;
  byId("auto-start-inherited").textContent = `Use inherited setting (${state.inheritedAutoStart ? "on" : "off"})`;
  byId("profile-pending").hidden = !state.profilePending;
  for (const notice of feedback) {
    const message = notice.dataset.feedbackFor === state.feedback?.scope ? state.feedback : undefined;
    notice.classList.toggle("error", Boolean(message?.error));
    const text = message?.text ?? "";
    if (notice.textContent !== text) notice.textContent = text;
  }
  updateControls();
  renderProfileMenu(state.profileMenu);
});

vscode.postMessage({ type: "ready" });
