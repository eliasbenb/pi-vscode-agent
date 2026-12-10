/** Each command's id suffix and its title, which the Command Palette shows after "Pi: ". */
export const COMMANDS = {
  openDashboard: "Open Dashboard",
  setUp: "Set Up Chat",
  setUpAgents: "Set Up Agents Window",
  signIn: "Sign In",
  signOut: "Sign Out",
  editProfile: "Edit Profile",
  importProfile: "Import Profile",
  restartHost: "Restart Host",
  reinstallRuntime: "Reinstall Runtime",
  configurePorts: "Configure Ports",
  deleteSession: "Delete Session",
  showDiagnostics: "Show Diagnostics",
  disconnect: "Disconnect",
} as const;

export type Command = keyof typeof COMMANDS;
export const commandId = (command: Command) => `piAgent.${command}`;

/** Matches a command named in prose, such as "Run Pi: Restart Host to retry". */
export const COMMAND_MENTION = /Pi: ([A-Z][A-Za-z]*(?: [A-Z][A-Za-z]*)*)/g;

const byTitle = new Map(Object.entries(COMMANDS).map(([command, title]) => [title as string, command as Command]));

/** The commands a message tells the reader to run, in the order it names them. */
export function mentionedCommands(message: string) {
  const found = new Set<Command>();
  for (const [, title] of message.matchAll(COMMAND_MENTION)) {
    const command = byTitle.get(title!);
    if (command) found.add(command);
  }
  return [...found];
}
