// Records the README demos: node demo/src/main.mjs [chat|agents|setup-chat|setup-pi|setup-agents|setup|all]
// Clips that fit the README land in demo/out as demo-<scene>.gif and .mp4; anything else is named failed-<scene>.
import { copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { log, paths } from "./env.mjs";
import { Human } from "./human.mjs";
import { scenes } from "./scenario.mjs";
import * as agents from "./scenes/agents.mjs";
import * as chat from "./scenes/chat.mjs";
import * as setup from "./scenes/setup.mjs";
import { showEditor } from "./scenes/ui.mjs";
import { encode, record } from "./screen.mjs";
import { setStage } from "./stage.mjs";

const clips = {
  chat: { play: chat.play, conversation: scenes.chat },
  agents: { ...agents, conversation: scenes.agents },
  "setup-chat": { play: setup.chat, tutorial: { coldStart: true } },
  "setup-pi": { play: setup.pi, tutorial: {} },
  "setup-agents": { play: setup.agents, tutorial: { managed: false, seedChats: true } },
};

const [wanted = "all"] = process.argv.slice(2);
const allNames = Object.keys(clips);
const names =
  wanted === "all" ? allNames : wanted === "setup" ? allNames.filter((name) => clips[name].tutorial) : [wanted];
if (!names.every((name) => Object.hasOwn(clips, name)))
  throw new Error(`Unknown scene ${wanted}. Pick one of ${allNames.join(", ")}, setup, or all.`);

await mkdir(paths.out, { recursive: true });
for (const file of await readdir(paths.out))
  if (names.some((name) => file.startsWith(`demo-${name}.`) || file.startsWith(`failed-${name}`)))
    await rm(join(paths.out, file));
const stage = await setStage();
const misfits = [];
try {
  for (const name of names) {
    log(`Scene: ${name}`);
    const clip = clips[name];
    const window = clip.tutorial
      ? await stage.openTutorial(name, clip.tutorial)
      : await stage.openShowcase(clip.conversation);
    const { app, page, reopen } = window;
    try {
      await clip.setup?.({ app, page });
      await showEditor(page);
      const human = new Human(page);
      await delay(1500);
      const base = join(paths.work, name);
      const recording = await record(`${base}.mkv`, async (capture) => {
        await delay(400);
        await clip.play({ app, page, human, reopen, scene: clip.conversation, ...capture });
      });
      const seconds = encode(recording, base);
      const [min, max] = clip.tutorial ? [8, 35] : [15, 25];
      const fits = seconds >= min && seconds <= max;
      if (!fits) misfits.push(`${name} runs ${seconds.toFixed(1)}s, outside ${min}–${max}s.`);
      for (const extension of ["gif", "mp4"])
        await copyFile(`${base}.${extension}`, join(paths.out, `${fits ? "demo" : "failed"}-${name}.${extension}`));
      log(`Wrote ${fits ? "demo" : "failed"}-${name}.gif (${seconds.toFixed(1)}s)`);
    } catch (error) {
      for (const [index, page] of window.app.windows().entries())
        await page.screenshot({ path: join(paths.out, `failed-${name}-${index}.png`) }).catch(() => {});
      throw error;
    } finally {
      await window.close();
    }
  }
} finally {
  stage.close();
}
if (misfits.length) {
  console.error(misfits.join("\n"));
  process.exit(1);
}
process.exit(0);
