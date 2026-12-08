# Pi VS Code Agent

Use [Pi](https://github.com/earendil-works/pi) in VS Code's own Chat sidebar or Agents window.

This extension integrates Pi with VS Code's native Chat functionality. VS Code shows the conversation, tool calls, and session history in its usual Chat UI. [`pi-ahp`](https://github.com/Qusic/pi-ahp) connects that UI to Pi, which uses your Pi profile and runs tools where your project lives: locally, in WSL, in a Dev Container, or over Remote SSH.

|            Chat             |            Agents             |
| :-------------------------: | :---------------------------: |
| ![](./assets/demo-chat.gif) | ![](./assets/demo-agents.gif) |

<details>
<summary><strong>Feature support 👈</strong></summary>
<br>

| Feature                             | Support | Notes                                                                                                                                                               |
| ----------------------------------- | :-----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native Chat sidebar                 |   ✅    |                                                                                                                                                                     |
| Agents window                       |   ✅    | Requires manual setup and an editor window to stay open.                                                                                                            |
| WSL                                 |   ✅    |                                                                                                                                                                     |
| Dev Containers                      |   ✅    |                                                                                                                                                                     |
| Remote SSH                          |   ✅    |                                                                                                                                                                     |
| Multiple VS Code windows            |   ✅    |                                                                                                                                                                     |
| Streaming replies                   |   ✅    |                                                                                                                                                                     |
| Reasoning display                   |   ✅    | When provided by the model.                                                                                                                                         |
| Tool calls                          |   ✅    |                                                                                                                                                                     |
| Model selection                     |   ✅    |                                                                                                                                                                     |
| Thinking levels                     |   ✅    |                                                                                                                                                                     |
| Provider authentication             |   ✅    | Sign in once in VS Code; every host uses it.                                                                                                                        |
| Conversation history                |   ✅    | Kept per VS Code workspace. Chats from the Pi CLI aren't listed.                                                                                                    |
| Session deletion                    |   🟡    | Use `Pi: Delete Session`. Native Chat deletion is disabled due to potential session loss.                                                                           |
| Checkpoint restore                  |   🟡    | Rewinds the conversation but not file edits.                                                                                                                        |
| Context usage                       |   ✅    |                                                                                                                                                                     |
| Automatic compaction                |   ✅    |                                                                                                                                                                     |
| Manual `/compact`                   |   ❌    |                                                                                                                                                                     |
| Pi instructions                     |   ✅    | Supports `AGENTS.md`, `SYSTEM.md`, and `APPEND_SYSTEM.md`.                                                                                                          |
| VS Code instructions                |   ❌    | Native Instructions picker and `.instructions.md` integration are unavailable.                                                                                      |
| Skills, prompts, and slash commands |   🟡    | Pi skills (`/skill:name`) and prompt templates (`/name`) work when typed, but aren't listed in native autocomplete.                                                 |
| Custom agent selection              |   ❌    | Pi subagents aren't exposed as selectable native Chat agents.                                                                                                       |
| `@` file references                 |   ✅    |                                                                                                                                                                     |
| File attachments                    |   ✅    |                                                                                                                                                                     |
| Image attachments                   |   ✅    | Requires a vision-capable model.                                                                                                                                    |
| Other VS Code context attachments   |   🟡    | Not all attachment types have been tested. VS Code also attaches your active editor to each message; turn that off with `chat.implicitContext.includeActiveEditor`. |
| Per-turn file diffs                 |   ❌    |                                                                                                                                                                     |
| Tool approvals                      |   ❌    |                                                                                                                                                                     |
| Interactive questions               |   ❌    |                                                                                                                                                                     |

_✅ means the feature is supported natively through direct integration with VS Code. 🟡 means the feature is either partially supported or not natively integrated. ❌ means the feature is not supported._

</details>

## Get started

### Prerequisites

- VS Code Desktop 1.149 or later.
- Node.js 24+ and npm on the VS Code host's `PATH`.

### Installation

- VS Code Marketplace: [eliasbenb.pi-vscode-agent](https://marketplace.visualstudio.com/items?itemName=eliasbenb.pi-vscode-agent) (recommended).
- Install from VSIX: [GitHub Releases](https://github.com/eliasbenb/pi-vscode-agent/releases).
- Build from source: [Build locally](#build-locally).

### Set up Chat

1. Open the project and run **Pi: Set Up Chat** from the Command Palette.
2. Approve the managed runtime install and allow Pi to register the host in User Settings.
3. In the Chat Sessions page, select **Pi [folder-name]** in the agent picker. The host you select determines the project, not the active editor or window.
4. Select a model (requires [Pi setup](#set-up-pi)) and start chatting.

### Set up Pi

By default, the extension manages Pi's profile for you, so you sign in once and every host uses it.

- **Sign in:** Run **Pi: Sign In** and choose a provider, or choose **Open Pi and run /login myself**. When you exit Pi, the extension saves the sign-in in VS Code's secret storage on your computer. Pi on each host asks VS Code for it and never writes it to disk there. **Pi: Sign Out** removes one.
- **Settings and models:** Run **Pi: Edit Profile** to edit the managed `settings.json` or `models.json`. They're stored with your VS Code user data on your computer and copied to each host when Pi starts. Changes Pi makes to them on a host don't carry over.
- **Use environment variables:** Set the provider's variables in the environment VS Code uses to launch Pi.
- **Use your own Pi profile instead:** Set `piAgent.profileDirectory` to the absolute path of a Pi profile on the machine running Pi. Pi then uses that profile's credentials, settings, extensions, and skills, as it does in a terminal, and the managed profile is ignored.

### Set up Agents (optional)

1. In the project window, run **Pi: Set Up Agents Window** and choose **Copy URL and Open Agents**.
2. In the Agents window, run **Agents: Add Remote Agent Host…**, paste the URL, and use the name shown by Pi. If Agents asks for a folder, pick the project folder on that host.
3. Keep at least one window for the project open. Agents and Chat use the same Pi host. If the address or token changes, remove the old entry in Agents and repeat setup. Agents entries are added manually and Pi does not edit them.

### Commands and settings

The status bar shows whether Pi is running in the window; click it for the next step or the list of Pi commands.

| Command                      | Use it to                                                              |
| ---------------------------- | ---------------------------------------------------------------------- |
| **Pi: Set Up Chat**          | Install Pi and add this workspace's host to the Chat agent picker.     |
| **Pi: Set Up Agents Window** | Copy the URL that adds this host to the Agents window.                 |
| **Pi: Sign In**              | Sign in to a model provider.                                           |
| **Pi: Sign Out**             | Sign out of a provider in the managed profile.                         |
| **Pi: Edit Profile**         | Edit Pi's `settings.json` or `models.json`, or switch profiles.        |
| **Pi: Import Profile**       | Copy sign-ins, `settings.json`, and `models.json` from a Pi folder.    |
| **Pi: Restart Host**         | Apply sign-ins, profile changes, and new models.                       |
| **Pi: Reinstall Runtime**    | Reinstall Pi's pinned runtime in this environment.                     |
| **Pi: Configure Ports**      | Fix the listener port, or forward the port yourself on a remote.       |
| **Pi: Delete Session**       | Delete a chat from this workspace.                                     |
| **Pi: Show Diagnostics**     | Show what Pi is running, where, and the last error details.            |
| **Pi: Disconnect**           | Stop using Pi in this workspace, and optionally uninstall the runtime. |

Settings:

- `piAgent.autoStart` (default on): start Pi when you open a workspace that already uses it. Turn it off to start Pi yourself from the status bar.
- `piAgent.profileDirectory`: leave it blank for the managed profile, or set it to a Pi profile on the machine running Pi.

## Build locally

This project uses [mise](https://github.com/jdx/mise) for its tooling.

```shell
mise trust
mise install
mise run setup
mise run package
```

Use **Extensions: Install from VSIX…** to install the resulting file.

## Release

_This is just for me, the dev, feel free to ignore._

[Release Please](https://github.com/googleapis/release-please) opens a release PR on `main` that bumps `package.json` and updates the [changelog](CHANGELOG.md) from Conventional Commits.

**Prequisites:**

1. Enable **Allow GitHub Actions to create and approve pull requests** in the repository's Actions settings.
2. Create a `marketplace` environment with protected branch `main`.
3. Configure Trusted Publishing in Visual Studio Marketplace under the `marketplace` environment.
4. Create a repository variable `PUBLISH_TO_MARKETPLACE=true`
