/* global acquireVsCodeApi */
const vscode = acquireVsCodeApi();
const byId = (id) => document.getElementById(id);
const autoStart = byId("auto-start");
const profile = byId("profile-directory");
const save = byId("save-profile");
const primary = byId("primary-action");
const actions = [...document.querySelectorAll("[data-action]")];
let state;
let busy = true;

function updateControls() {
  byId("settings-fields").disabled = busy;
  autoStart.disabled = !state?.canEditAutoStart;
  profile.disabled = !state?.canEditProfile;
  save.disabled = profile.disabled || profile.value === state.profile;
  for (const button of [primary, ...actions]) button.disabled = busy;
}

function send(message) {
  if (busy) return;
  busy = true;
  updateControls();
  vscode.postMessage(message);
}

for (const button of [primary, ...actions]) {
  button.addEventListener("click", () => send({ type: "action", action: button.dataset.action }));
}
autoStart.addEventListener("change", () => send({ type: "autoStart", value: autoStart.value }));
profile.addEventListener("input", updateControls);
byId("profile-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!save.disabled) send({ type: "profile", value: profile.value });
});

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
    details.append(term, description);
  }
  setNotice("agents-warning", state.agentsWarning);
  primary.hidden = !state.primary;
  primary.textContent = state.primary?.label ?? "";
  primary.dataset.action = state.primary?.action ?? "";
  for (const button of actions) {
    button.hidden = !state.actions.includes(button.dataset.action) || button.dataset.action === state.primary?.action;
  }
  for (const id of ["host-actions", "common-actions", "maintenance"]) {
    const group = byId(id);
    group.hidden = !group.querySelector("button:not([hidden])");
  }
  autoStart.value = state.autoStart;
  byId("auto-start-inherited").textContent = `Use inherited setting (${state.inheritedAutoStart ? "on" : "off"})`;
  byId("profile-pending").hidden = !state.profilePending;
  byId("feedback").classList.toggle("error", Boolean(state.feedback?.error));
  setNotice("feedback", state.feedback?.text);
  updateControls();
});

vscode.postMessage({ type: "ready" });
