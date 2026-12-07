import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "#/common";

/**
 * Whether `pid` is the host started for this lease generation. A PID file outlives its process, and
 * PIDs are reused (notably after a container or WSL restart), so a live PID alone doesn't mean Pi is
 * still running. The host's starting environment names its generation. Where that can't be read
 * (no procfs), assume the PID is ours, as before.
 */
export async function isLeaseHost(pid: number, generation: string, procRoot = "/proc") {
  try {
    await stat(join(procRoot, "self"));
  } catch {
    return true;
  }
  try {
    const environment = (await readFile(join(procRoot, String(pid), "environ"), "latin1")).split("\0");
    return environment.includes(`PI_VSCODE_GENERATION=${generation}`);
  } catch (error) {
    if (isRecord(error) && ["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(String(error.code))) return false;
    return true;
  }
}
