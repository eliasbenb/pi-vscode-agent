// Drive VS Code's manual Agents registration without putting the copied token in a recording or log.
import { errors } from "playwright-core";
import { workspace, agentsHost } from "./scenario.mjs";
import { answerDialog, appears, dialogButton, reveal, runCommand } from "./vscode.mjs";

export const environmentPicker = 'a.action-label[aria-label^="Environment where the agent runs"]';
export const remoteWorkspaceLabel = `${workspace.name} [${agentsHost}]`;

const addHostCommand = "Agents: Add Remote Agent Host...";
const inputWithPrompt = (page, text) => page.locator(".quick-input-widget", { hasText: text }).locator("input.input");

async function openAgents({ app, page, human, caption, skip }) {
  caption("1. Run Pi: Set Up Agents Window from the editor.");
  await runCommand(page, "Pi: Set Up Agents Window", () => human?.pause(750));
  const opened = app.waitForEvent("window");
  const copyLabel = "Copy URL and Open Agents";
  if (human) {
    const copy = dialogButton(page, copyLabel);
    await copy.waitFor();
    await human.pause(850);
    await human.click(copy);
  } else await answerDialog(page, copyLabel);

  return skip(async () => {
    const agents = await opened;
    // The workbench exists behind the splash screen. Wait for the actual composer before showing it.
    await agents.locator(environmentPicker).waitFor({ timeout: 60_000 });
    await agents.locator(".interactive-input-part .monaco-editor").first().waitFor({ timeout: 60_000 });
    const signedOut = agents.getByText("Continue Without Signing In", { exact: true });
    if (await appears(signedOut, 1200)) {
      try {
        await signedOut.click({ timeout: 5000 });
      } catch (error) {
        // Agents may dismiss the prompt itself while Playwright waits for an actionable button.
        if (!(error instanceof errors.TimeoutError) || (await signedOut.isVisible())) throw error;
      }
      await signedOut.waitFor({ state: "hidden", timeout: 5000 });
    }
    await reveal(app, "Agents");
    return agents;
  });
}

/** The showcase uses the same flow off camera; the tutorial adds captions and holds to the real prompts. */
export async function addHost({ app, page, human, caption = () => {}, skip = (work) => work() }) {
  const agents = await openAgents({ app, page, human, caption, skip });
  await human?.pause(650, 800);
  const address = inputWithPrompt(agents, "Paste a host, host:port, or WebSocket URL");
  const name = inputWithPrompt(agents, "Name Remote Agent Host");
  let mask;
  try {
    // Startup notifications sometimes close the prompt. Retry the command rather than pasting into
    // an unrelated input. Leave the mask in place if the scene fails and takes a screenshot.
    for (let attempt = 0; !(await name.isVisible()); attempt++) {
      if (attempt === 6) throw new Error("Agents didn't accept Pi's URL");
      if (!(await address.isVisible())) {
        caption("2. In Agents, run Add Remote Agent Host.");
        await runCommand(agents, addHostCommand, () => human?.pause(2500, 2700));
        if (!(await appears(address, 2000))) continue;
      }
      mask ??= await agents.addStyleTag({
        content: ".quick-input-widget input.input { -webkit-text-security: disc !important; }",
      });
      if ((await address.evaluate((element) => getComputedStyle(element).webkitTextSecurity)) !== "disc")
        throw new Error("Agents connection input is not masked");
      caption("3. Paste the copied URL. Keep the token private.");
      await human?.pause(350, 450);
      await address.press("Control+a");
      // Paste directly: Playwright can include the value of fill() in an error message.
      await address.press("Control+v");
      await human?.pause(1300, 1500);
      if (!(await address.isVisible())) continue;
      await address.press("Enter");
      await appears(name, 2500);
    }
    caption("4. Name the host and keep the editor window open.");
    await name.fill(agentsHost);
  } finally {
    await app.evaluate(({ clipboard }) => clipboard.clear());
  }
  await mask?.evaluate((style) => style.remove());
  await human?.pause(2500, 2700);
  await name.press("Enter");
  await agents.getByText(remoteWorkspaceLabel).first().waitFor();
  return agents;
}
