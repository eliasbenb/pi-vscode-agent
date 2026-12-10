// Records the README demos: node demo/src/main.mjs [chat|agents|all]
// Clips that fit the README land in demo/out as demo-<scene>.gif and .mp4; anything else is named failed-<scene>.
import { copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { log, paths } from "./env.mjs";
import { Human } from "./human.mjs";
import { scenes } from "./scenario.mjs";
import * as agents from "./scenes/agents.mjs";
import * as chat from "./scenes/chat.mjs";
import { showEditor } from "./scenes/ui.mjs";
import { encode, record } from "./screen.mjs";
import { setStage } from "./stage.mjs";

const choreography = { chat, agents };
/** How long a README GIF may run, in seconds. */
const LENGTH = { min: 15, max: 25 };

const [wanted = "all"] = process.argv.slice(2);
const names = wanted === "all" ? Object.keys(choreography) : [wanted];
if (!names.every((name) => name in choreography))
  throw new Error(`Unknown scene ${wanted}. Pick one of ${Object.keys(choreography).join(", ")}, or all.`);

await mkdir(paths.out, { recursive: true });
for (const file of await readdir(paths.out))
  if (names.some((name) => file.startsWith(`demo-${name}.`) || file.startsWith(`failed-${name}`)))
    await rm(join(paths.out, file));
const stage = await setStage();
const misfits = [];
try {
  for (const name of names) {
    log(`Scene: ${name}`);
    const scene = scenes[name];
    const { app, page, close } = await stage.open(scene);
    try {
      await choreography[name].setup?.({ app, page });
      await showEditor(page);
      const human = new Human(page);
      await delay(1500);
      const recording = await record(join(paths.work, `${name}.mkv`), async (skip) => {
        await delay(400);
        await choreography[name].play({ app, page, human, skip, scene });
      });
      const seconds = encode(recording, join(paths.work, name));
      const fits = seconds >= LENGTH.min && seconds <= LENGTH.max;
      if (!fits) misfits.push(`${name} runs ${seconds.toFixed(1)}s, outside ${LENGTH.min}–${LENGTH.max}s.`);
      for (const extension of ["gif", "mp4"])
        await copyFile(
          join(paths.work, `${name}.${extension}`),
          join(paths.out, `${fits ? "demo" : "failed"}-${name}.${extension}`),
        );
      log(`Wrote ${fits ? "demo" : "failed"}-${name}.gif (${seconds.toFixed(1)}s)`);
    } catch (error) {
      for (const [index, window] of app.windows().entries())
        await window.screenshot({ path: join(paths.out, `failed-${name}-${index}.png`) }).catch(() => {});
      throw error;
    } finally {
      await close();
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
