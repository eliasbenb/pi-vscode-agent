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
  const picker = page.locator(".quick-input-widget");
  caption("1. Run Pi: Sign In and choose your provider.");
  await runCommand(page, "Pi: Sign In", () => human.pause(800));
  await human.click(picker.getByText("Anthropic", { exact: true }).first());
  caption("2. Choose a sign-in method. This demo uses a fake key.");
  const useKey = picker.getByText("Use an API key", { exact: true });
  await useKey.waitFor();
  await human.pause(850);
  await human.click(useKey);
  const terminal = page.locator(".terminal-wrapper");
  await terminal
    .getByText(/Enter Anthropic API key/)
    .first()
    .waitFor({ timeout: 30_000 });
  await human.pause(1000);
  caption("3. Finish sign-in and close the login terminal.");
  await page.keyboard.type("demo-not-a-real-key");
  await human.press("Enter");
  await skip(() => page.getByText("Pi saved your sign-in for every workspace.", { exact: false }).first().waitFor());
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
