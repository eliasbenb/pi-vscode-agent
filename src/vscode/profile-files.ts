import * as vscode from "vscode";
import { PiError } from "#/common";
import { isPortableProfilePath, type ProfileEntry } from "#/host/profile-sync";
import { child, ifPresent } from "#/vscode/desktop";

/** Reads the desktop profile over VS Code's file API, even when the extension runs remotely. */
export async function* readProfileTree(folder: vscode.Uri, signal: AbortSignal): AsyncGenerator<ProfileEntry> {
  const fs = vscode.workspace.fs;
  const root = await ifPresent(fs.stat(folder));
  signal.throwIfAborted();
  if (!root) return;
  if (root.type !== vscode.FileType.Directory)
    throw new PiError("Use a regular directory for the managed Pi profile, not a file or symbolic link.");

  async function* walk(directory: vscode.Uri, prefix: string): AsyncGenerator<ProfileEntry> {
    for (const [name, type] of await fs.readDirectory(directory)) {
      signal.throwIfAborted();
      const path = `${prefix}${name}`;
      if (!isPortableProfilePath(path) || (type & vscode.FileType.SymbolicLink) !== 0) continue;
      const uri = child(directory, name);
      if (type === vscode.FileType.Directory) yield* walk(uri, `${path}/`);
      else if (type === vscode.FileType.File) yield { path, contents: await fs.readFile(uri) };
    }
  }

  yield* walk(folder, "");
}
