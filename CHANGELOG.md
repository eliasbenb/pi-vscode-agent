# Changelog

## [2.1.0](https://github.com/eliasbenb/pi-vscode-agent/compare/v2.0.0...v2.1.0) (2026-12-18)


### Features

* **dashboard:** display the pi executable and profile paths in the dashboard ([493fc42](https://github.com/eliasbenb/pi-vscode-agent/commit/493fc42f4f5ad79eaaab394589280984d36bd6d9))
* **runtime:** update to pi-ahp 0.8.0 ([2bc11f4](https://github.com/eliasbenb/pi-vscode-agent/commit/2bc11f4e6ecaba2eaf3ec05d8948001d346af54c))
* **session:** add 'delete all sessions'  option ([8e9672b](https://github.com/eliasbenb/pi-vscode-agent/commit/8e9672bf28babd1d00d23716721f335f959753b6))

## [2.0.0](https://github.com/eliasbenb/pi-vscode-agent/compare/v1.1.0...v2.0.0) (2026-12-18)


### ⚠ BREAKING CHANGES

* **profile:** Pi: Sign In, Sign Out, and Import Profile are removed. Use /login and /logout in Pi: Open Terminal, or copy files into the profile folder. Existing sign-ins move into the managed profile's auth.json, which now syncs to every host as a plain file.

### Features

* **auth:** share managed credentials with Pi SDK workers ([03262d7](https://github.com/eliasbenb/pi-vscode-agent/commit/03262d76a08bcc111fb82664ee0c75cff42dfb70))
* **profile:** sync the profile both ways and sign in from a Pi terminal ([ab628ad](https://github.com/eliasbenb/pi-vscode-agent/commit/ab628ad74030e06f81dded096e9d8b737819ebb1))
* **runtime:** clean up old runtimes after installing a new one ([49cf216](https://github.com/eliasbenb/pi-vscode-agent/commit/49cf21620b52faba0eee6d10326a416091415602))
* **runtime:** install pi-ahp and Pi from a shipped lockfile ([9e09e41](https://github.com/eliasbenb/pi-vscode-agent/commit/9e09e418e02599e496199936a51e6bad669c855e))
* **runtime:** update to pi-ahp 0.7.0 and Pi 1.10.0 ([fcd4dcf](https://github.com/eliasbenb/pi-vscode-agent/commit/fcd4dcfcf0bc9953bc5711423ddc1e7d5e51de59))
* **status:** show when the profile stops syncing ([e5029ee](https://github.com/eliasbenb/pi-vscode-agent/commit/e5029eee62e5016fc7b8ba5295acb55ad67ab580))


### Bug Fixes

* **host:** restrict preload initialization to the main thread ([d5eb358](https://github.com/eliasbenb/pi-vscode-agent/commit/d5eb358a627231fc3e0839305d191708e13d24b7))
* **runtime:** handle Node.js shims and symlinked storage during Pi installation ([a97aaba](https://github.com/eliasbenb/pi-vscode-agent/commit/a97aaba18fa31679a38a49db822d09a82fbc24cf))
* **status:** keep the Pi icon in the status bar in every state ([0b10ecd](https://github.com/eliasbenb/pi-vscode-agent/commit/0b10ecd056dcbc675f325ac6fd11ea365fccf3d0))


### Performance Improvements

* defer establish WebSocket connections until requested ([6d40abf](https://github.com/eliasbenb/pi-vscode-agent/commit/6d40abf139bc25f6a987ad3f7b302d22445d7e73))

## [1.1.0](https://github.com/eliasbenb/pi-vscode-agent/compare/v1.0.0...v1.1.0) (2026-12-11)


### Features

* **dashboard:** add an extension dashboard ([7b4c835](https://github.com/eliasbenb/pi-vscode-agent/commit/7b4c835094bc777f912b516c0fcad3007f2ae6c8))
* **managed-node:** add managed Node.js installation and integration ([f6023bc](https://github.com/eliasbenb/pi-vscode-agent/commit/f6023bc43ef5a5494b47fbef0cb68691b901b59b))
* **profile:** sync managed files and streamline editing ([d8d1a29](https://github.com/eliasbenb/pi-vscode-agent/commit/d8d1a29fd78d784c50f0df6678f95aee772b4ff4))
* **tunnels:** label forwarded port tunnels with 'Pi AHP' ([ef89e9d](https://github.com/eliasbenb/pi-vscode-agent/commit/ef89e9db21114e043383faf12750472f9ad4bc6a))


### Bug Fixes

* **host:** make port forwarding safer ([d275c88](https://github.com/eliasbenb/pi-vscode-agent/commit/d275c88525315b49d84f3575055f7ed4be7c44eb))
* **host:** quiet startup ([3cb5693](https://github.com/eliasbenb/pi-vscode-agent/commit/3cb5693fdcd0ad0839c09bdbcc80cd0b06012cf8))
* **managed-node:** silently continue when VS Code's extension host can return no Node.js process report ([5832b5b](https://github.com/eliasbenb/pi-vscode-agent/commit/5832b5b87a9015b2e04db566ddfea7260356671e))
* **profile:** open settings on the current host ([d8979fd](https://github.com/eliasbenb/pi-vscode-agent/commit/d8979fdc62cc9ceced85e7442019cacdea936db1))

## [1.0.0](https://github.com/eliasbenb/pi-vscode-agent/compare/v0.2.0...v1.0.0) (2026-12-09)


### ⚠ BREAKING CHANGES

* **chat:** Pi needs the remoteAgentHost proposal enabled in argv.json, which Pi: Set Up Chat offers to do. Remove the chat.workspaceRemoteAgentHosts entries earlier versions added. Chats from 0.2.0 aren't listed.
* **commands:** The `piAgent.agentDirectory` setting is renamed to `piAgent.profileDirectory`, and command IDs are renamed (`setup`->`setUp`, `login`->`signIn`, `openProfile`->`editProfile`, `update`->`reinstallRuntime`, `listenerPort`/`forwarding`->`configurePorts`, `diagnostics`->`showDiagnostics`, `remove`->`disconnect`). Existing settings and keybindings must be updated.
* **profiles:** A blank `piAgent.agentDirectory` no longer falls back to `PI_CODING_AGENT_DIR` or Pi's default profile; it now uses the extension's managed profile, so existing users switch profiles and sign-ins.

### Features

* **chat:** give each workspace its own Pi host in its own window ([77f05f2](https://github.com/eliasbenb/pi-vscode-agent/commit/77f05f2f0eab56e162cefb5cac52c324d5b5a113))
* **diagnostics:** add a copyable report with tokens redacted ([6b014f2](https://github.com/eliasbenb/pi-vscode-agent/commit/6b014f2b865c5b374c42aa06c7d7dc425d93f62a))
* **diagnostics:** report installed pi-ahp and Pi versions and paths ([214d845](https://github.com/eliasbenb/pi-vscode-agent/commit/214d84598bcb3ac7e9818afe5ab67752d804cb81))
* **ports:** change port forwarding without restarting Pi ([cbec070](https://github.com/eliasbenb/pi-vscode-agent/commit/cbec070e129c8f5555594db2b7a891b4263608aa))
* **profile:** add import profile functionality to clone an existing config ([96ce62f](https://github.com/eliasbenb/pi-vscode-agent/commit/96ce62f08d0592e1941dc1ef4388be3209e7dd7b))
* **profiles:** add managed Pi profiles and credential handling ([198f632](https://github.com/eliasbenb/pi-vscode-agent/commit/198f63295cd73d424f29b385de2191b52294c115))
* **settings:** add piAgent.autoStart ([6ea0bbb](https://github.com/eliasbenb/pi-vscode-agent/commit/6ea0bbb0396ae4f2da1f79664ec4859b0de3189c))
* **status:** show project, models and runtime in the tooltip ([a049806](https://github.com/eliasbenb/pi-vscode-agent/commit/a0498065c677e77f5af2c88888adb4b18f29b00a))


### Bug Fixes

* **chat:** stop open chats from turning read-only ([302cb60](https://github.com/eliasbenb/pi-vscode-agent/commit/302cb60d1ff2ab34726ddcb25bb84a7f070ab3c5))


### Code Refactoring

* **commands:** rename and consolidate commands ([6b71512](https://github.com/eliasbenb/pi-vscode-agent/commit/6b71512419cc56b96801783613e37d8362d8bf86))

## [0.2.0](https://github.com/eliasbenb/pi-vscode-agent/compare/v0.1.1...v0.2.0) (2026-12-08)


### Features

* **profile:** offer a restart when the Pi profile changes ([8ee04b2](https://github.com/eliasbenb/pi-vscode-agent/commit/8ee04b2d053e8ee94ad8683c7bfdc5f564fec35d))


### Bug Fixes

* **attachments:** translate vscode-remote URIs for Pi ([3bcb04d](https://github.com/eliasbenb/pi-vscode-agent/commit/3bcb04d2f4efb1fca99123df6478a4db6e55bdff))
* **lifecycle:** pause lease checks after the machine suspends ([ad42d1e](https://github.com/eliasbenb/pi-vscode-agent/commit/ad42d1e6fd193407fc92eb83b37bb0e661ca3568))
* **lifecycle:** tolerate transient health check failures ([7e87176](https://github.com/eliasbenb/pi-vscode-agent/commit/7e8717697f905c5700a03cdbdcad7596e4c08a7b))
* **lifecycle:** verify the PID file's process before trusting it ([9273916](https://github.com/eliasbenb/pi-vscode-agent/commit/92739165dca165191c867676b46b3524a68b8442))

## [0.1.1](https://github.com/eliasbenb/pi-vscode-agent/compare/v0.1.0...v0.1.1) (2026-12-04)


### Bug Fixes

* **forwarding:** persist the current Pi listener port when selected ([aa7d3f9](https://github.com/eliasbenb/pi-vscode-agent/commit/aa7d3f97cdfd4af89fa3980ca035b400d1983499))

## 0.1.0 (2026-12-04)


### Features

* **agents:** reuse the Pi host in the Agents window ([81dc109](https://github.com/eliasbenb/pi-vscode-agent/commit/81dc10978750b80ae85e5edd9c2774d74400b088))
* **chat:** connect workspaces to VS Code Chat ([8f95a75](https://github.com/eliasbenb/pi-vscode-agent/commit/8f95a75aa2f161208c81ddba20bad6fce2e49960))
* **login:** add native login provider selection ([bfdd96c](https://github.com/eliasbenb/pi-vscode-agent/commit/bfdd96c95eb8512a8a3e495b313539fc2fc16daa))
* **registration:** manage Chat hosts in User Settings ([177bf47](https://github.com/eliasbenb/pi-vscode-agent/commit/177bf4753dafadefbb4a0ccb91edf34ad71fd5d0))
* **runtime:** launch the managed Pi host ([b68cae8](https://github.com/eliasbenb/pi-vscode-agent/commit/b68cae82e7c0e12e9cee221af3f26bccd459cacd))
* **sessions:** add a confirmed delete command ([4420f4f](https://github.com/eliasbenb/pi-vscode-agent/commit/4420f4f8964a51f8a8baf026f6b4718ad81d9018))
* **usage:** add chat usage tracking ([4894501](https://github.com/eliasbenb/pi-vscode-agent/commit/48945010f2d553b39d3f36274e256cf1b3f0bc5d))
* **workspace:** isolate Pi hosts per project ([89594c9](https://github.com/eliasbenb/pi-vscode-agent/commit/89594c9c749ecbb6daece1f955832bfc90e74433))


### Bug Fixes

* **ci:** correct release-please ignore pattern ([01f364e](https://github.com/eliasbenb/pi-vscode-agent/commit/01f364e6899a676129dc27764b57e3da989ce422))
* **ci:** correct release-please ignore pattern ([2c47b76](https://github.com/eliasbenb/pi-vscode-agent/commit/2c47b76c3272f54d8e079de73975c6feab6948d1))

## Changelog
