import { addHost, remoteWorkspaceLabel } from "../remote-host.mjs";
import { workspace } from "../scenario.mjs";
import { dialogButton, runCommand, waitForPi } from "../vscode.mjs";
import { menuItem } from "./ui.mjs";

async function openPiPicker(page, human) {
  const maximize = page.locator('a[aria-label="Maximize Secondary Side Bar"]');
  if (!(await maximize.isVisible())) await human.click(page.locator('.titlebar a[aria-label="Toggle Chat"]'));
  await human.click(maximize);
  const chat = page.locator(".interactive-session").first();
  await human.click(chat.locator("a.action-label", { hasText: /^Copilot$/ }).first());
  return menuItem(page, `Pi [${workspace.name}]`);
}

export async function chat({ page, human, caption, skip, reopen }) {
  caption("1. Open a workspace and run Pi: Set Up Chat.");
  await runCommand(page, "Pi: Set Up Chat", () => human.pause(800));
  caption("2. Allow the Chat API, then quit and reopen VS Code.");
  const enable = dialogButton(page, "Enable");
  await enable.waitFor();
  await human.pause(1050);
  await human.click(enable);
  await dialogButton(page, "Quit VS Code").waitFor();
  await human.pause(1150);
  await skip(async () => {
    await human.click(dialogButton(page, "Quit VS Code"));
    ({ page } = await reopen());
    await dialogButton(page, "Install").waitFor({ timeout: 60_000 });
  });
  human.use(page);
  caption("3. Approve the Pi runtime install.");
  await human.pause(900);
  await human.click(dialogButton(page, "Install"));
  await skip(() => waitForPi(page, { timeout: 600_000 }));
  caption("4. Find Pi in Chat. Next: connect a model provider.");
  await human.hover(await openPiPicker(page, human));
  await human.pause(2400, 2600);
}

export async function pi({ page, human, caption, skip }) {
  const terminal = page.locator(".terminal-wrapper");
  const shown = (text) => terminal.getByText(text).first().waitFor({ timeout: 30_000 });
  caption("1. Run Pi: Open Terminal.");
  await runCommand(page, "Pi: Open Terminal", () => human.pause(800));
  // Pi's input box stays at the bottom of the terminal once Pi is ready, while its startup hints scroll away.
  await shown(/─{20}/);
  await human.pause(900);
  caption("2. Run /login and choose a sign-in method. This demo uses a fake key.");
  await human.type("/login anthropic");
  // Enter would only accept the highlighted provider suggestion, so close the suggestions first.
  await human.press("Escape");
  await human.press("Enter");
  await shown("Sign in with an API key");
  await human.pause(850);
  await human.press("ArrowDown");
  await human.press("Enter");
  await shown(/Enter Anthropic API key/);
  await human.pause(1000);
  await page.keyboard.type("demo-not-a-real-key");
  await human.press("Enter");
  await shown(/Credentials saved/);
  caption("3. Exit Pi so Chat and your other hosts get the sign-in.");
  await human.pause(850);
  await human.type("/quit");
  await human.press("Enter");
  await skip(() => page.getByText("so Chat loads them", { exact: false }).first().waitFor());
  await human.pause(850);
  caption("4. Run Pi: Restart Host to load your models in Chat.");
  await runCommand(page, "Pi: Restart Host", () => human.pause(850));
  await skip(() => waitForPi(page, { needsModels: true, timeout: 30_000 }));
  await human.click(await openPiPicker(page, human));
  await human.click(page.locator("a.model-picker-name").first());
  await page.locator(".chat-model-picker-model", { hasText: "Claude" }).first().waitFor();
  await human.pause(2300, 2600);
}

export async function agents(options) {
  const page = await addHost(options);
  options.human.use(page);
  options.caption("Your workspace and its chats now appear in Agents.");
  await options.human.hover(page.getByText(remoteWorkspaceLabel).first());
  await options.human.pause(2500, 2800);
}
