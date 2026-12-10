// The Agents window: open it from the editor, run a chat on Pi in this workspace, pick a model, and ask.
import { setTimeout as delay } from "node:timers/promises";
import { agentsHost, workspace } from "../scenario.mjs";
import { answerDialog, closeWindows, reveal, runCommand } from "../vscode.mjs";
import { ask, menuItem, pickModel, waitForReply } from "./ui.mjs";

const environmentPicker = 'a.action-label[aria-label^="Environment where the agent runs"]';

/** Off camera, adds Pi's host to Agents as the README says. Pi takes a new port each launch, so every launch needs it. */
export async function setup({ app, page }) {
  await runCommand(page, "Pi: Set Up Agents Window");
  const opened = app.waitForEvent("window");
  await answerDialog(page, "Copy URL and Open Agents");
  const agents = await opened;
  await agents.waitForSelector(".monaco-workbench", { timeout: 60_000 });
  await reveal(app, "Agents");
  const url = await app.evaluate(({ clipboard }) => clipboard.readText());
  await runCommand(agents, "Agents: Add Remote Agent Host...");
  // A GitHub sign-in notice can take focus while Agents starts, so keep submitting until it asks for a name.
  const input = agents.locator(".quick-input-widget input.input");
  const naming = agents.locator(".quick-input-widget", { hasText: "Name Remote Agent Host" });
  for (let attempt = 0; !(await naming.isVisible()); attempt++) {
    if (attempt === 10) throw new Error("Agents didn't accept Pi's URL");
    await input.fill(url);
    await input.press("Enter");
    await naming.waitFor({ timeout: 3000 }).catch(() => {});
  }
  await input.fill(agentsHost);
  await input.press("Enter");
  await agents.getByText(`${workspace.name} [${agentsHost}]`).first().waitFor();
  // Agents remembers its layout. Without the side panel, the pickers have room for their labels.
  const sidePanel = agents.locator('.titlebar a[aria-label^="Toggle Side Panel"]');
  if (await sidePanel.evaluate((element) => element.classList.contains("checked"))) await sidePanel.click();
  await delay(1000);
  await closeWindows(app, "Agents");
  await runCommand(page, "Notifications: Clear All Notifications");
}

export async function play({ app, page, human, skip, scene }) {
  await human.pause(500);
  const opened = app.waitForEvent("window");
  await human.click(page.locator(".titlebar .open-in-agents-titlebar-widget"));
  // Off the title bar, where the new window's own button would show a tooltip.
  await human.moveTo(430, 300);
  const agents = await skip(async () => {
    const window = await opened;
    await window.locator(environmentPicker, { hasText: /\S/ }).waitFor({ timeout: 60_000 });
    await window.getByText(`${workspace.name} [${agentsHost}]`).first().waitFor();
    // The pickers reflow for a moment after they appear.
    await delay(1200);
    return window;
  });
  await reveal(app, "Agents");
  human.use(agents);
  await human.pause(500);

  await human.click(agents.locator(environmentPicker));
  await human.click(menuItem(agents, agentsHost), { x: 0.2 });
  await human.pause(250);
  await human.click(agents.locator('a.action-label[aria-label="Choose a workspace for the new session"]'));
  await human.click(menuItem(agents, workspace.name), { x: 0.25 });
  await human.pause(300);
  await pickModel(human, agents, scene);
  await ask(human, agents, scene.prompt);
  await human.moveTo(470, 560);
  await waitForReply(agents, scene);
  await human.pause(1700);
}
