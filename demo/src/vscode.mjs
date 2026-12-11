import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { _electron as electron, errors } from "playwright-core";
import { EXTENSION_ID, log, paths, SCREEN, VSCODE_VERSION } from "./env.mjs";

const root = join(paths.cache, `vscode-${VSCODE_VERSION}`);
const binary = join(root, "code");

/** VS Code without a GitHub sign-in nags about Copilot, which a viewer's own VS Code wouldn't. */
const HIDE_NAGS = `
.chat-input-notice-notification,
.sessions-account-titlebar-widget,
.titlebar .chat-setup-titlebar-entry,
.titlebar .monaco-button.chat-setup-button,
.titlebar .action-item:has(> .update-indicator),
.statusbar-item[id="chat.statusBarEntry"] { display: none !important; }
`;

const env = () => ({ ...process.env, DONT_PROMPT_WSL_INSTALL: "1" });

export async function downloadVsCode() {
  if (existsSync(binary)) return;
  log(`Downloading VS Code ${VSCODE_VERSION}`);
  const archive = `${root}.tar.gz`;
  const url = `https://update.code.visualstudio.com/${VSCODE_VERSION}/linux-x64/stable`;
  execFileSync("curl", ["-fsSL", "--retry", "8", "--retry-all-errors", "-C", "-", "-o", archive, url], {
    stdio: "inherit",
  });
  await mkdir(root, { recursive: true });
  execFileSync("tar", ["-xzf", archive, "-C", root, "--strip-components=1"]);
  await rm(archive);
}

export function installExtension(vsix, userData = paths.userData) {
  const cli = join(root, "bin", "code");
  const args = [`--user-data-dir=${userData}`, `--extensions-dir=${paths.extensions}`, "--install-extension"];
  execFileSync(cli, [...args, vsix], { stdio: "inherit", env: env() });
}

/**
 * Opens VS Code on `folder`. Its window fills the screen; windows it opens later wait off-screen until `reveal`
 * brings them in, so nobody sees them half-drawn.
 */
export async function launch(folder, { userData = paths.userData, enableApi = true } = {}) {
  const app = await electron.launch({
    executablePath: binary,
    args: [
      `--user-data-dir=${userData}`,
      `--extensions-dir=${paths.extensions}`,
      ...(enableApi ? [`--enable-proposed-api=${EXTENSION_ID}`] : []),
      "--skip-welcome",
      "--skip-release-notes",
      "--disable-telemetry",
      "--disable-updates",
      "--disable-gpu",
      "--password-store=basic",
      folder,
    ],
    env: env(),
    cwd: paths.home,
    timeout: 120_000,
  });
  const page = await app.firstWindow();
  await page.waitForSelector(".monaco-workbench", { timeout: 120_000 });
  await app.evaluate(
    ({ app: electronApp, BrowserWindow }, { css, screen }) => {
      const onStage = new WeakSet();
      const style = (window) => window.webContents.insertCSS(css).catch(() => {});
      const show = (window) => {
        onStage.add(window);
        window.setBounds({ x: 0, y: 0, ...screen });
        window.moveTop();
        window.focus();
      };
      // VS Code restores a window's saved bounds after creating it, so keep putting it back until it's shown.
      const offStage = (window) => {
        const { x, width, height } = window.getBounds();
        if (!onStage.has(window) && (x !== screen.width || width !== screen.width || height !== screen.height))
          window.setBounds({ x: screen.width, y: 0, ...screen });
      };
      for (const window of BrowserWindow.getAllWindows()) {
        style(window);
        show(window);
      }
      electronApp.on("browser-window-created", (_event, window) => {
        for (const event of ["show", "ready-to-show", "move", "resize"]) window.on(event, () => offStage(window));
        window.webContents.on("dom-ready", () => style(window));
        offStage(window);
      });
      globalThis.demoReveal = (title) => {
        const window = BrowserWindow.getAllWindows().find((entry) => entry.getTitle().startsWith(title));
        if (window) show(window);
        return Boolean(window);
      };
    },
    { css: HIDE_NAGS, screen: SCREEN },
  );
  return { app, page };
}

/** Brings the window whose title starts with `title` on screen and on top. Without a window manager, nothing else does. */
export async function reveal(app, title) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await app.evaluate((_electron, prefix) => globalThis.demoReveal(prefix), title)) return;
    await delay(100);
  }
  throw new Error(`No ${title} window to reveal`);
}

export async function closeWindows(app, title) {
  await app.evaluate(({ BrowserWindow }, prefix) => {
    for (const window of BrowserWindow.getAllWindows()) if (window.getTitle().startsWith(prefix)) window.close();
  }, title);
}

/** Closes VS Code, killing it if it hangs on the way out. */
export async function close(app) {
  const pid = app.process().pid;
  await Promise.race([app.close().catch(() => {}), delay(15_000)]);
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}

/** Runs a command from the palette; the tutorials can pause to show it before submitting. */
export async function runCommand(page, title, beforeSubmit) {
  await page.keyboard.press("F1");
  const input = page.locator(".quick-input-widget input.input");
  await input.fill(`>${title}`);
  await page.locator(".quick-input-list .monaco-list-row", { hasText: title }).first().waitFor();
  await beforeSubmit?.();
  await input.press("Enter");
}

/** Tests briefly for optional UI without swallowing failures other than a timeout. */
export async function appears(locator, timeout) {
  try {
    await locator.waitFor({ timeout });
    return true;
  } catch (error) {
    if (error instanceof errors.TimeoutError) return false;
    throw error;
  }
}

export const dialogButton = (page, text) =>
  page.locator(".monaco-dialog-box .dialog-buttons .monaco-button", { hasText: text }).first();

export async function answerDialog(page, button, timeout = 60_000) {
  const locator = dialogButton(page, button);
  await locator.waitFor({ timeout });
  await locator.click();
}

/** A host can be registered with Chat before it has any models. */
export async function waitForPi(page, { running = true, needsModels = false, timeout = 120_000 } = {}) {
  const item = page.locator(`.statusbar-item[id="${EXTENSION_ID}"]`);
  const ready = '[aria-label^="Pi: Running"]' + (needsModels ? "" : ', [aria-label^="Pi: Sign-in needed"]');
  await (running ? item.and(page.locator(ready)) : item).waitFor({ timeout });
}
