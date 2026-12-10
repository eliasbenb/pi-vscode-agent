import { findModel } from "../scenario.mjs";

const capitalize = (text) => text[0].toUpperCase() + text.slice(1);

/** A row of the open picker menu. Submenu panels share its class, so they're left out. */
export const menuItem = (page, text) =>
  page.locator(".action-widget:not(.action-list-submenu-panel) .monaco-list-row", { hasText: text }).first();

/** The editor as someone would find it: Explorer open, Chat closed. */
export async function showEditor(page) {
  const toggle = page.locator('.titlebar a[aria-label^="Toggle Secondary Side Bar"]');
  if (await toggle.evaluate((element) => element.classList.contains("checked"))) await toggle.click();
  await page.locator(".part.auxiliarybar").waitFor({ state: "hidden" });
}

/** Picks the model from its provider's tab, then its thinking level from the model's details. */
export async function pickModel(human, page, { model, thinking }) {
  const picker = page.locator(".action-widget.chat-model-picker-widget");
  await human.click(page.locator("a.model-picker-name").first());
  // VS Code names a provider's tab after its ID.
  const tab = picker.locator(`a.monaco-button[aria-label="${capitalize(findModel(model).provider)}"]`);
  if (!(await tab.evaluate((element) => element.classList.contains("active")))) await human.click(tab);
  await human.click(picker.locator(".monaco-list-row.chat-model-picker-model", { hasText: model }).first(), {
    x: 0.25,
  });
  await picker.waitFor({ state: "hidden" });
  await human.pause(220);

  await human.click(page.locator("a.model-picker-config").first());
  await human.click(picker.locator(`span[data-label="${capitalize(thinking)}"]`).first());
  await human.pause(300);
  await human.press("Escape");
  await picker.waitFor({ state: "hidden" });
}

export async function ask(human, page, prompt) {
  await human.click(page.locator(".interactive-input-part .monaco-editor").first());
  await human.type(prompt);
  await human.press("Enter");
}

/** Waits until the scripted reply is on screen and Chat has summed up the turn ("Completed N steps"). */
export async function waitForReply(page, { reply }) {
  const ending = reply.at(-1).text.trim().split("\n").at(-1).replace(/[*_`]/g, "").slice(-24);
  await page.waitForFunction(
    (text) => document.body.innerText.includes(text) && /Completed \d+ steps?/.test(document.body.innerText),
    ending,
    { timeout: 90_000, polling: 100 },
  );
}
