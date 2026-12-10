// The Chat sidebar: open Chat, switch it to Pi, pick a model and thinking level, ask, and watch the reply.
import { workspace } from "../scenario.mjs";
import { ask, menuItem, pickModel, waitForReply } from "./ui.mjs";

export async function play({ page, human, scene }) {
  await human.pause(500);
  await human.click(page.locator('.titlebar a[aria-label="Toggle Chat"]'));
  await human.pause(400);
  await human.click(page.locator('a[aria-label="Maximize Secondary Side Bar"]'));
  // Glance over the old chats without resting on one, which would open its preview.
  await human.moveTo(600, 520);
  await human.pause(600);

  const chat = page.locator(".interactive-session").first();
  await human.click(chat.locator("a.action-label", { hasText: /^Copilot$/ }).first());
  await human.click(menuItem(page, `Pi [${workspace.name}]`));
  await human.pause(300);
  await pickModel(human, page, scene);
  await ask(human, chat, scene.prompt);
  // Lean back while the reply streams.
  await human.moveTo(565, 665);
  await waitForReply(page, scene);
  await human.pause(2000);
}
