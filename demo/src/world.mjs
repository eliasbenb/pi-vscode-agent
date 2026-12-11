// Everything the demos happen in: the user's home and project, VS Code's settings, Pi's profile, and old chats.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { EXTENSION_ID, paths } from "./env.mjs";
import { defaultModel, findModel, history, providers, workspace } from "./scenario.mjs";

export const folder = join(paths.home, "src", workspace.name);

async function write(path, content) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
}

export async function reset() {
  await rm(paths.work, { recursive: true, force: true });
  for (const entry of await readdir(paths.home)) await rm(join(paths.home, entry), { recursive: true, force: true });
}

/** Inter for the UI: the closest free match to Segoe UI, which VS Code uses on Windows. */
export async function writeFonts() {
  const prefer = (family, font) =>
    `  <alias binding="strong"><family>${family}</family><prefer><family>${font}</family></prefer></alias>`;
  await write(
    join(paths.home, ".config", "fontconfig", "fonts.conf"),
    [
      '<?xml version="1.0"?>',
      '<!DOCTYPE fontconfig SYSTEM "fonts.dtd">',
      "<fontconfig>",
      ...["system-ui", "sans-serif", "Ubuntu", "Droid Sans"].map((family) => prefer(family, "Inter")),
      ...["monospace", "Droid Sans Mono"].map((family) => prefer(family, "JetBrains Mono")),
      "</fontconfig>",
      "",
    ].join("\n"),
  );
}

/** A git checkout, so the status bar shows a branch. */
export async function writeWorkspace() {
  for (const [name, text] of Object.entries(workspace.files)) await write(join(folder, name), text);
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=Demo", "-c", "user.email=demo@example.com", ...args], { cwd: folder });
  git("init", "-q", "-b", workspace.branch);
  git("add", ".");
  git("commit", "-q", "-m", "Initial commit");
  // Pi lists the latest commit's changes, which for a root commit are every file. An empty commit lists none.
  git("commit", "-q", "--allow-empty", "-m", "Merge tag 'sched-core'");
}

export async function writeVsCodeSettings({ userData = paths.userData, managed = false } = {}) {
  await write(join(userData, "User", "settings.json"), {
    "workbench.colorTheme": "Default Dark Modern",
    "workbench.startupEditor": "none",
    "workbench.tips.enabled": false,
    "workbench.enableExperiments": false,
    "window.titleBarStyle": "custom",
    "window.dialogStyle": "custom",
    "window.restoreWindows": "none",
    "telemetry.telemetryLevel": "off",
    "update.mode": "none",
    "extensions.autoCheckUpdates": false,
    "extensions.autoUpdate": false,
    "extensions.ignoreRecommendations": true,
    "security.workspace.trust.enabled": false,
    "git.autofetch": false,
    "chat.tips.enabled": false,
    "terminal.integrated.gpuAcceleration": "off",
    ...(managed ? {} : { "piAgent.profileDirectory": paths.piProfile }),
  });
}

/** Points every scenario model at the fake endpoint. */
export async function writePiProfile(baseUrl) {
  const configured = Object.entries(providers).map(([provider, models]) => [
    provider,
    {
      baseUrl,
      api: "openai-completions",
      apiKey: "demo",
      models: models.map((model) => ({ reasoning: true, input: ["text", "image"], maxTokens: 64_000, ...model })),
    },
  ]);
  await write(join(paths.piProfile, "models.json"), { providers: Object.fromEntries(configured) });
  await setPiDefaults(defaultModel);
}

/** The model new chats start with. A scene sets it to the one it picks, so the picker doesn't flash another. */
export async function setPiDefaults({ model, thinking }) {
  const { provider, id } = findModel(model);
  await write(join(paths.piProfile, "settings.json"), {
    defaultProvider: provider,
    defaultModel: id,
    defaultThinkingLevel: thinking,
    quietStartup: true,
    lastChangelogVersion: "999.0.0",
  });
}

/** Writes the old chats as Pi sessions, dated so the sidebar groups them by day. Needs Pi set up first. */
export async function seedHistory(userData = paths.userData) {
  const workspaces = join(userData, "User", "globalStorage", EXTENSION_ID, "workspaces");
  const [host] = (await readdir(workspaces, { withFileTypes: true })).filter((entry) => entry.isDirectory());
  if (!host) throw new Error(`Pi hasn't set up a workspace in ${workspaces}`);
  const root = join(workspaces, host.name);
  const { provider, id: modelId } = findModel(defaultModel.model);
  for (const chat of history) {
    const id = randomUUID();
    const repliedAt = Date.now() - chat.ago * 60_000;
    const startedAt = new Date(repliedAt - 60_000).toISOString();
    const entry = (type, parentId, fields) => ({ type, id: randomUUID().slice(0, 8), parentId, ...fields });
    const model = entry("model_change", null, { timestamp: startedAt, provider, modelId });
    const thinking = entry("thinking_level_change", model.id, {
      timestamp: startedAt,
      thinkingLevel: defaultModel.thinking,
    });
    const asked = entry("message", thinking.id, {
      timestamp: startedAt,
      message: { role: "user", content: [{ type: "text", text: chat.prompt }], timestamp: repliedAt - 60_000 },
    });
    const replied = entry("message", asked.id, {
      timestamp: new Date(repliedAt).toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "text", text: chat.reply }],
        api: "openai-completions",
        provider,
        model: modelId,
        usage: {
          input: 18_000,
          output: 400,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 18_400,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: repliedAt,
      },
    });
    const session = { type: "session", version: 3, id, timestamp: startedAt, cwd: folder };
    const file = join(root, "history", "sessions", `${startedAt.replace(/[:.]/g, "-")}_${id}.jsonl`);
    await write(file, [session, model, thinking, asked, replied].map((line) => `${JSON.stringify(line)}\n`).join(""));
    // The sidebar shows a session's age from its file's modification time.
    await utimes(file, new Date(repliedAt), new Date(repliedAt));
    if (!chat.unread) {
      const hash = createHash("sha256").update(id).digest("hex");
      await write(join(root, "ahp", "metadata", "session", hash, "read.json"), {
        namespace: "session",
        id,
        key: "read",
        value: true,
      });
    }
  }
}
