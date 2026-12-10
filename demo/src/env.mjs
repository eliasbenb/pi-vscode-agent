import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../..", import.meta.url));

export const paths = {
  repo,
  /** Kept between runs: VS Code, npm's cache, and the packaged extension. */
  cache: join(repo, "demo", ".cache"),
  out: join(repo, "demo", "out"),
  /** Scratch space for one run. */
  work: "/tmp/demo",
  userData: "/tmp/demo/user-data",
  extensions: "/tmp/demo/extensions",
  piProfile: "/tmp/demo/pi-profile",
  /** The demo user's home, so paths in the UI look like a person's. */
  home: "/home/user",
};

export const EXTENSION_ID = "eliasbenb.pi-vscode-agent";
/** Pinned, because a new release can move what the scenes click. */
export const VSCODE_VERSION = "1.150.0";
/** The virtual screen, which is also the frame of the GIFs. */
export const SCREEN = { width: 720, height: 720 };

export const log = (...args) => console.log(`[demo ${new Date().toISOString().slice(11, 19)}]`, ...args);
