import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { log, paths } from "./env.mjs";
import { startFakeModel } from "./fake-model.mjs";
import { scenes } from "./scenario.mjs";
import { startScreen } from "./screen.mjs";
import { answerDialog, close, downloadVsCode, installExtension, launch, runCommand, waitForPi } from "./vscode.mjs";
import * as world from "./world.mjs";

const piRunning = () => {
  try {
    execFileSync("pgrep", ["-f", "pi-ahp/dist/bin/cli.js"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

/** Closes VS Code and waits for Pi to stop too, so the next window can start it again. */
async function shutDown(app) {
  await close(app);
  for (let waited = 0; piRunning() && waited < 15_000; waited += 250) await delay(250);
}

/**
 * Builds a fresh world with Pi set up in it, off camera. `open` then starts VS Code with Pi running for a scene;
 * each scene gets its own launch, so none depends on another's leftovers.
 */
export async function setStage() {
  process.env.npm_config_cache = join(paths.cache, "npm");
  await downloadVsCode();
  const stopScreen = await startScreen();
  await world.reset();
  await world.writeFonts();
  await world.writeWorkspace();
  await world.writeVsCodeSettings();
  const model = await startFakeModel(Object.values(scenes));
  await world.writePiProfile(model.baseUrl);
  installExtension(join(paths.cache, "pi-vscode-agent.vsix"));

  log("Setting up Pi");
  const setup = await launch(world.folder);
  await waitForPi(setup.page, { running: false });
  await runCommand(setup.page, "Pi: Set Up Chat");
  await answerDialog(setup.page, "Install");
  await waitForPi(setup.page, { timeout: 600_000 });
  await shutDown(setup.app);
  await world.seedHistory();

  return {
    /** Opens VS Code with Pi running, its new chats defaulting to the scene's model. */
    async open(scene) {
      if (scene) await world.setPiDefaults(scene);
      const opened = await launch(world.folder);
      await waitForPi(opened.page);
      return { ...opened, close: () => shutDown(opened.app) };
    },
    close() {
      model.stop();
      stopScreen();
    },
  };
}
