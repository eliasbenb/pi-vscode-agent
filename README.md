# Pi VS Code Agent

Use [Pi](https://github.com/earendil-works/pi) in VS Code's own Chat sidebar or Agents window.

This extension integrates Pi with VS Code's native Chat functionality. VS Code shows the conversation, tool calls, and session history in its usual Chat UI. [`pi-ahp`](https://github.com/Qusic/pi-ahp) connects that UI to Pi, which uses your Pi profile and runs tools where your project lives: locally, in WSL, in a Dev Container, or over Remote SSH.

Each VS Code workspace gets its own Pi host and chat history, and only that workspace's window lists them. A folder, a `.code-workspace` file, and the same folder in WSL or a Dev Container are separate workspaces.

|                                         Chat                                         |                                         Agents                                         |
| :----------------------------------------------------------------------------------: | :------------------------------------------------------------------------------------: |
| ![](https://raw.githubusercontent.com/eliasbenb/pi-vscode-agent/demos/demo-chat.gif) | ![](https://raw.githubusercontent.com/eliasbenb/pi-vscode-agent/demos/demo-agents.gif) |

<details>
<summary><strong>Feature support 👈</strong></summary>
<br>

| Feature                             | Support | Notes                                                                                                               |
| ----------------------------------- | :-----: | ------------------------------------------------------------------------------------------------------------------- |
| Native Chat sidebar                 |   ✅    |                                                                                                                     |
| Agents window                       |   ✅    | Requires manual setup and an editor window to stay open.                                                            |
| WSL                                 |   ✅    |                                                                                                                     |
| Dev Containers                      |   ✅    |                                                                                                                     |
| Remote SSH                          |   ✅    |                                                                                                                     |
| Multiple VS Code windows            |   ✅    |                                                                                                                     |
| Streaming replies                   |   ✅    |                                                                                                                     |
| Reasoning display                   |   ✅    | When provided by the model.                                                                                         |
| Tool calls                          |   ✅    |                                                                                                                     |
| Model selection                     |   ✅    |                                                                                                                     |
| Thinking levels                     |   ✅    |                                                                                                                     |
| Provider authentication             |   ✅    |                                                                                                                     |
| Workspace chat isolation            |   ✅    |                                                                                                                     |
| Conversation history                |   ✅    |                                                                                                                     |
| Session deletion                    |   🟡    | Use `Pi: Delete Session`. Native Chat deletion is disabled due to potential session loss.                           |
| Checkpoint restore                  |   🟡    | Rewinds the conversation but not file edits.                                                                        |
| Context usage                       |   ✅    |                                                                                                                     |
| Automatic compaction                |   ✅    |                                                                                                                     |
| Manual `/compact`                   |   ✅    | Add optional instructions after `/compact` to guide the summary.                                                    |
| Pi instructions                     |   ✅    | Supports `AGENTS.md`, `SYSTEM.md`, and `APPEND_SYSTEM.md`.                                                          |
| VS Code instructions                |   ❌    | Native Instructions picker and `.instructions.md` integration are unavailable.                                      |
| Skills, prompts, and slash commands |   🟡    | Type `/skill:name` for skills or `/name` for prompt templates and extension commands. Commands can't show dialogs.  |
| Custom agent selection              |   ❌    | Pi subagents aren't exposed as selectable native Chat agents.                                                       |
| `@` file references                 |   ✅    |                                                                                                                     |
| File attachments                    |   ✅    |                                                                                                                     |
| Image attachments                   |   ✅    | Requires a vision-capable model.                                                                                    |
| Other VS Code context attachments   |   🟡    | Not all attachment types have been tested.                                                                          |
| Per-turn file diffs                 |   ❌    |                                                                                                                     |
| Tool approvals                      |   ❌    |                                                                                                                     |
| Interactive questions               |   ❌    |                                                                                                                     |

_✅ means the feature is supported natively through direct integration with VS Code. 🟡 means the feature is either partially supported or not natively integrated. ❌ means the feature is not supported._

</details>

## Get started

### Prerequisites

- VS Code Desktop 1.149 or later.

### Installation

- VS Code Marketplace: [eliasbenb.pi-vscode-agent](https://marketplace.visualstudio.com/items?itemName=eliasbenb.pi-vscode-agent) (recommended).
- Install from VSIX: [GitHub Releases](https://github.com/eliasbenb/pi-vscode-agent/releases).
- Build from source: [Build locally](#build-locally).

_Note: for testers (unstable), the extension is also automatically built against every commit by GitHub Actions. You can access these builds by going to the [CI Actions tab](https://github.com/eliasbenb/pi-vscode-agent/actions/workflows/ci.yml) and downloading the VSIX file from a successful run's artifacts._

### Set up Chat

1. Open your workspace and run **Pi: Set Up Chat** from the Command Palette, or click the Pi icon in the status bar and choose **Set Up Chat**.
2. If prompted, allow Pi to enable the Chat API, then quit and reopen VS Code. Setup resumes when the workspace reopens.
3. Approve the runtime install. On supported hosts without a usable Node.js and npm, the prompt also asks to download a private copy.
4. [Connect a model provider](#set-up-pi).
5. In Chat, select **Pi [workspace-name]** in the agent picker, then choose a model and start chatting.

<details>
<summary>📺 Watch: Set up Chat</summary>

![Enable the Chat API, install Pi, and find it in the agent picker](https://raw.githubusercontent.com/eliasbenb/pi-vscode-agent/demos/demo-setup-chat.gif)

</details>

### Set up Pi

**For most users:** Run **Pi: Open Terminal**, then run `/login` in Pi and choose a provider. Exit Pi when you're done, then run **Pi: Restart Host** so Chat loads your models. Sign out with `/logout` the same way.

**Already have a Pi profile?**

- **Copy it in:** Run **Pi: Edit Profile**, choose **Open Profile Folder**, and copy files such as `auth.json`, `settings.json`, `models.json`, and your skills from your Pi profile (usually `~/.pi/agent`).
- **Use it in place:** In **Pi: Edit Profile**, set the profile directory to its absolute path on the machine running Pi. This sets `piAgent.profileDirectory`.
- **Use environment variables:** Set your provider's variables in the environment VS Code uses to start Pi on the workspace host. You can skip `/login` for that provider.

**Use Pi in a terminal:** Run **Pi: Open Terminal** to run Pi with the same profile and chats as Chat. Either can continue the other's conversations.

**Edit the profile:** Run **Pi: Edit Profile** and choose **Open Profile Folder**. You can edit `settings.json` and `models.json`, or add skills, prompts, and instructions.

The managed profile lives on your desktop, and each host runs Pi on its own copy. The two sync both ways when a host starts, while it runs, and when a Pi terminal exits. A change on one side reaches the other. When both sides change the same file, `auth.json`, `settings.json`, and other JSON files merge by top-level key; for other files, the desktop's version wins. Hosts share sign-ins, settings, models, instructions, extensions, skills, prompts, themes, and agents. Installed dependencies, caches, session history, and symbolic links stay on each host. To reset a host's copy, delete its profile folder: the next sync restores it from your desktop. File contents are synced, not permissions. Declare Pi packages in `settings.json` so they can be installed on each host.

Run **Pi: Restart Host** after changing the profile so the updates reach Chat.

<details>
<summary>📺 Watch: Set up Pi</summary>

![Sign in to a model provider and restart Pi to load the model picker](https://raw.githubusercontent.com/eliasbenb/pi-vscode-agent/demos/demo-setup-pi.gif)

</details>

### Set up Agents (optional)

1. In the project window, run **Pi: Set Up Agents Window** and choose **Copy URL and Open Agents**.
2. In the Agents window, run **Agents: Add Remote Agent Host…**, paste the URL, and use the name shown by Pi. If Agents asks for a folder, pick the project folder on that host.
3. Keep the workspace's window open. Agents and Chat use the same Pi host, so Agents lists the workspace's chats. If the address or token changes, remove the old entry in Agents and repeat setup. Agents entries are added manually and Pi does not edit them.

<details>
<summary>📺 Watch: Set up Agents</summary>

![Set up Agents: copy the connection URL, add the host, and find the workspace](https://raw.githubusercontent.com/eliasbenb/pi-vscode-agent/demos/demo-setup-agents.gif)

</details>

### Commands and settings

Click the Pi icon in the status bar, or run **Pi: Open Dashboard**, to see host status, edit settings, and run Pi commands in one tab.

| Command                      | Use it to                                                              |
| ---------------------------- | ---------------------------------------------------------------------- |
| **Pi: Open Dashboard**       | See host status, change settings, and run Pi commands.                 |
| **Pi: Set Up Chat**          | Install Pi and add this workspace's host to its window's Chat.         |
| **Pi: Set Up Agents Window** | Copy the URL that adds this host to the Agents window.                 |
| **Pi: Open Terminal**        | Run Pi in a terminal with Chat's profile and chats.                    |
| **Pi: Edit Profile**         | Open the profile folder, or switch to a profile on this host.          |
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

Use **Extensions: Install from VSIX…** to install the resulting file, then [set up Chat](#set-up-chat).

### Record the README demos

With Docker running, use `mise run demo` to render all five GIFs and matching MP4s in `demo/out/`. To render only the setup tutorials, run `mise exec -- ./demo/run.sh setup`. The recordings use an isolated VS Code profile and don't need real provider credentials.

## Release

_This is just for me, the dev, feel free to ignore._

[Release Please](https://github.com/googleapis/release-please) opens a release PR on `main` that bumps `package.json` and updates the [changelog](CHANGELOG.md) from Conventional Commits.

**Prerequisites:**

1. Enable **Allow GitHub Actions to create and approve pull requests** in the repository's Actions settings.
2. Create a `marketplace` environment with protected branch `main`.
3. Configure Trusted Publishing in Visual Studio Marketplace under the `marketplace` environment.
4. Create a repository variable `PUBLISH_TO_MARKETPLACE=true`
