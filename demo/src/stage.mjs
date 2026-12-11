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

async function setUpChat(page) {
  await waitForPi(page, { running: false });
  await runCommand(page, "Pi: Set Up Chat");
  await answerDialog(page, "Install");
  await waitForPi(page, { timeout: 600_000 });
}

/** Owns the current window across a tutorial restart, including when preparation fails. */
async function openWorkspace(options, prepare) {
  const open = () => launch(world.folder, options);
  let window = await open();
  const close = () => shutDown(window.app);
  try {
    await prepare(window.page);
  } catch (error) {
    await close();
    throw error;
  }
  return {
    get app() {
      return window.app;
    },
    get page() {
      return window.page;
    },
    async reopen() {
      await close();
      window = await open();
      return window;
    },
    close,
  };
}

/** Prepares the shared fixtures. Individual clips pick a showcase or a clean tutorial profile. */
export async function setStage() {
  process.env.npm_config_cache = join(paths.cache, "npm");
  // The demos don't need a network model catalog. The sign-in clip uses the real terminal
  // prompt for a fixture key, never account OAuth or a request to a real model provider.
  process.env.PI_OFFLINE = "1";
  await downloadVsCode();
  await world.reset();
  await world.writeFonts();
  await world.writeWorkspace();
  const model = await startFakeModel(Object.values(scenes));
  const vsix = join(paths.cache, "pi-vscode-agent.vsix");
  let stopScreen;
  try {
    await world.writePiProfile(model.baseUrl);
    stopScreen = await startScreen();
  } catch (error) {
    model.stop();
    throw error;
  }
  let showcaseReady = false;

  return {
    async openShowcase(conversation) {
      if (!showcaseReady) {
        log("Setting up Pi for the showcase");
        await world.writeVsCodeSettings();
        installExtension(vsix);
        const setup = await openWorkspace(undefined, setUpChat);
        await setup.close();
        await world.seedHistory();
        showcaseReady = true;
      }
      if (conversation) await world.setPiDefaults(conversation);
      return openWorkspace(undefined, (page) => waitForPi(page, { needsModels: true }));
    },
    /** Start each tutorial without another clip's chats, sign-ins, or configured hosts. */
    async openTutorial(name, { coldStart = false, managed = true, seedChats = false }) {
      const userData = join(paths.work, name);
      await world.writeVsCodeSettings({ userData, managed });
      installExtension(vsix, userData);
      return openWorkspace({ userData, enableApi: !coldStart }, async (page) => {
        if (coldStart) await waitForPi(page, { running: false });
        else await setUpChat(page);
        if (seedChats) await world.seedHistory(userData);
      });
    },
    close() {
      model.stop();
      stopScreen();
    },
  };
}
