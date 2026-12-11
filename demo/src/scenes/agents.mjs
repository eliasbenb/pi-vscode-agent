// Showcase an ordinary Pi chat in the Agents window.
import { setTimeout as delay } from "node:timers/promises";
import { addHost, environmentPicker, remoteWorkspaceLabel } from "../remote-host.mjs";
import { agentsHost, workspace } from "../scenario.mjs";
import { closeWindows, reveal, runCommand } from "../vscode.mjs";
import { ask, menuItem, pickModel, waitForReply } from "./ui.mjs";

/** Off camera, adds Pi's host before recording a conversation in the showcase. */
export async function setup({ app, page }) {
  const agents = await addHost({ app, page });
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
    await window.getByText(remoteWorkspaceLabel).first().waitFor();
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
