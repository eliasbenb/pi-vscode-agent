import * as vscode from "vscode";
import { COMMANDS, commandId, mentionedCommands, type Command } from "#/commands";
import { PiError } from "#/common";

const RECENT_LINES = 200;

/** Tokens and secrets are 43 base64url characters. */
export const redact = (text: string) => text.replace(/[A-Za-z0-9_-]{43}/g, "<redacted>");

/** What went wrong, as written for the person. */
export const describeError = (error: unknown) =>
  redact(error instanceof PiError ? error.message : "Something went wrong. Run Pi: Show Diagnostics for details.");

/**
 * How Pi tells the person what happened: the Pi output channel, created once there's something in it, and
 * notifications. Nothing is shown once `signal` aborts, as the window closes.
 */
export class Reporter implements vscode.Disposable {
  private channel?: vscode.OutputChannel;
  private readonly lines: string[] = [];

  constructor(private readonly signal: AbortSignal) {}

  /** The lines logged most recently, for a bug report. */
  get recent() {
    return this.lines.join("\n");
  }

  log(line: string) {
    this.output.appendLine(line);
    this.lines.push(`${new Date().toISOString()} ${line}`);
    if (this.lines.length > RECENT_LINES) this.lines.splice(0, this.lines.length - RECENT_LINES);
  }

  show() {
    this.output.show(true);
  }

  /** Shows `message` with a button for each Pi command it names, so "Run Pi: Restart Host" is one click. */
  notify(message: string, { error = false, commands = [] as Command[] } = {}) {
    const offered = [...new Set([...mentionedCommands(message), ...commands])];
    const show = error ? vscode.window.showErrorMessage : vscode.window.showInformationMessage;
    void Promise.resolve(show(message, ...offered.map((command) => COMMANDS[command])))
      .then((title) => {
        const command = offered.find((command) => COMMANDS[command] === title);
        if (command && !this.signal.aborted) return vscode.commands.executeCommand(commandId(command));
      })
      .catch(() => {});
  }

  /** Logs details and returns the user-facing message, showing it unless `quiet`. */
  report(error: unknown, { quiet = false } = {}) {
    if (this.signal.aborted) return;
    const problem = describeError(error);
    this.log(`Error: ${problem}`);
    const detail = error instanceof PiError ? error.cause : error;
    if (detail instanceof Error) this.log(redact(detail.stack ?? detail.message));
    else if (typeof detail === "string") this.log(redact(detail));
    if (!quiet) this.notify(`Pi: ${problem}`, { error: true, commands: ["showDiagnostics"] });
    return problem;
  }

  dispose() {
    this.channel?.dispose();
  }

  private get output() {
    return (this.channel ??= vscode.window.createOutputChannel("Pi"));
  }
}
