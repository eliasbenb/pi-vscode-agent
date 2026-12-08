const assert = require("node:assert/strict");
const { readdirSync, readFileSync, statSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { COMMANDS, COMMAND_MENTION, commandId, mentionedCommands } = require("#/commands");
const { contributes } = require("#/package.json");

const root = path.resolve(__dirname, "..");
function sources(directory) {
  return readdirSync(directory).flatMap((name) => {
    const file = path.join(directory, name);
    return statSync(file).isDirectory() ? sources(file) : /\.m?ts$/.test(name) ? [file] : [];
  });
}
const documents = [...sources(path.join(root, "src")), path.join(root, "README.md")].map((file) => ({
  file: path.relative(root, file),
  text: readFileSync(file, "utf8"),
}));

test("the manifest contributes exactly the extension's commands, all in the Pi category", () => {
  assert.deepEqual(
    contributes.commands,
    Object.entries(COMMANDS).map(([command, title]) => ({ command: commandId(command), title, category: "Pi" })),
  );
  const ids = new Set(contributes.commands.map(({ command }) => command));
  for (const { command } of contributes.menus.commandPalette) assert(ids.has(command), command);
});

test("every command named in a message or the README exists", () => {
  const titles = new Set(Object.values(COMMANDS));
  for (const { file, text } of documents) {
    for (const [mention, title] of text.matchAll(COMMAND_MENTION)) assert(titles.has(title), `${file}: ${mention}`);
  }
});

test("every piAgent setting, command, or context key named in the source or README exists", () => {
  const settings = new Set(Object.keys(contributes.configuration.properties));
  const known = new Set([...Object.keys(COMMANDS), "connected", "enabled"]);
  for (const { file, text } of documents) {
    for (const [name, key] of text.matchAll(/piAgent\.([A-Za-z]+)/g))
      assert(settings.has(name) || known.has(key), `${file}: ${name}`);
  }
});

test("a message's command mentions become its buttons, once each and in order", () => {
  assert.deepEqual(
    mentionedCommands("Run Pi: Disconnect, then Pi: Set Up Chat. If that fails, run Pi: Disconnect again."),
    ["disconnect", "setUp"],
  );
  assert.deepEqual(mentionedCommands("Pi: Couldn't reach Pi. Try Pi: Restart Host."), ["restartHost"]);
  assert.deepEqual(mentionedCommands("Run Agents: Add Remote Agent Host."), []);
});
