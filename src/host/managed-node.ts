import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { PiError } from "#/common";
import { accessible, closed, NODE_BINARY, probeNode, type NodeTools } from "#/host/node";

export const MANAGED_NODE_VERSION = "24.24.0";
// Pinned from https://nodejs.org/dist/v24.24.0/SHASUMS256.txt, not fetched at install time.
const CHECKSUMS = new Map([
  ["darwin-arm64", "a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14"],
  ["darwin-x64", "584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272"],
  ["linux-arm64", "b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8"],
  ["linux-x64", "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937"],
  ["win-arm64", "e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f"],
  ["win-x64", "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc"],
]);
const NODE_DIST = `https://nodejs.org/dist/v${MANAGED_NODE_VERSION}`;
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const WINDOWS = process.platform === "win32";
const run = promisify(execFile);

export function isManagedNodeDirectory(name: string) {
  return /^node-v\d+\.\d+\.\d+-(?:darwin|linux|win)-(?:arm64|x64)$/.test(name);
}

async function findTar() {
  const candidates = WINDOWS
    ? [join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe")]
    : ["/usr/bin/tar", "/bin/tar"];
  for (const file of candidates) if (isAbsolute(file) && (await accessible(file, constants.X_OK))) return file;
  throw new PiError("Couldn't find the system tar needed to unpack Node.js. Install tar or provide Node.js and npm.");
}

async function fetchArchive(url: string, file: string, checksum: string, signal: AbortSignal) {
  const hash = createHash("sha256");
  let bytes = 0;
  const download = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
  download.throwIfAborted();
  try {
    const response = await fetch(url, { redirect: "error", signal: download });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new PiError(`Couldn't download Node.js from nodejs.org (HTTP ${response.status}).`);
    }
    const verify = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        if (bytes > MAX_ARCHIVE_BYTES) return done(new PiError("The Node.js download exceeded its size limit."));
        hash.update(chunk);
        done(null, chunk);
      },
    });
    await pipeline(response.body, verify, createWriteStream(file, { mode: 0o600, flags: "wx" }), { signal: download });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof PiError) throw error;
    throw new PiError("Couldn't download Node.js from nodejs.org. Check this host's network connection and storage.", {
      cause: error,
    });
  }
  if (hash.digest("hex") !== checksum) throw new PiError("The Node.js download failed checksum verification.");
}

function nodePaths(directory: string) {
  return {
    node: join(directory, WINDOWS ? "" : "bin", NODE_BINARY),
    npm: join(directory, WINDOWS ? "" : "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  };
}

/** A private Node distribution (including npm) shared by this extension's workspaces on one host. */
export class ManagedNode {
  static forHost(storage: string) {
    const target = `${WINDOWS ? "win" : process.platform}-${process.arch}`;
    const checksum = CHECKSUMS.get(target);
    if (!checksum) return;
    return new ManagedNode(storage, `node-v${MANAGED_NODE_VERSION}-${target}`, checksum);
  }

  readonly directory: string;

  private constructor(
    private readonly storage: string,
    private readonly name: string,
    private readonly checksum: string,
  ) {
    this.directory = join(storage, name);
  }

  /** Check only before offering a download: VS Code's extension host may not provide process reports. */
  async canInstall(signal: AbortSignal) {
    signal.throwIfAborted();
    if (process.platform !== "linux") return true;
    // The pinned Linux archives require glibc. Don't run a project-provided getconf from PATH.
    for (const file of ["/usr/bin/getconf", "/bin/getconf"]) {
      try {
        const { stdout } = await run(file, ["GNU_LIBC_VERSION"], { signal, timeout: 5000, maxBuffer: 1024 });
        signal.throwIfAborted();
        return /^glibc \d/.test(stdout);
      } catch {
        signal.throwIfAborted();
      }
    }
    return false;
  }

  private async tools(directory: string, signal: AbortSignal): Promise<NodeTools | undefined> {
    const tools = nodePaths(directory);
    if (
      (await accessible(tools.npm)) &&
      (await probeNode(tools.node, directory, signal))?.version === MANAGED_NODE_VERSION
    )
      return tools;
  }

  installed(signal: AbortSignal) {
    return this.tools(this.directory, signal);
  }

  /** Called only after consent and while holding the runtime installation lock. */
  async install(signal: AbortSignal): Promise<NodeTools> {
    signal.throwIfAborted();
    const cached = await this.installed(signal);
    if (cached) return cached;
    const tar = await findTar();
    const staging = await mkdtemp(join(this.storage, "node-install-"));
    try {
      const filename = `${this.name}.${WINDOWS ? "zip" : "tar.gz"}`;
      const archive = join(staging, filename);
      await fetchArchive(`${NODE_DIST}/${filename}`, archive, this.checksum, signal);
      signal.throwIfAborted();
      // Only extract the exact verified archive. Run no shell and no workspace-provided extractor.
      const child = spawn(tar, ["-xf", archive], {
        cwd: staging,
        env: { ...process.env, TAR_OPTIONS: undefined },
        stdio: "ignore",
        windowsHide: true,
        signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
      });
      const { code } = await closed(child);
      signal.throwIfAborted();
      if (code !== 0) throw new PiError("Couldn't unpack the Node.js archive. Check this host's free disk space.");
      const extracted = join(staging, this.name);
      if (!(await this.tools(extracted, signal)))
        throw new PiError("The downloaded Node.js and npm couldn't run on this host.");
      // This replaces only a missing or incomplete cache. A good install was returned above.
      signal.throwIfAborted();
      await rm(this.directory, { recursive: true, force: true });
      signal.throwIfAborted();
      await rename(extracted, this.directory);
      return nodePaths(this.directory);
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }
}
