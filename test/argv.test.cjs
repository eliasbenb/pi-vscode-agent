const assert = require("node:assert/strict");
const { test } = require("node:test");
const { parse } = require("jsonc-parser");
const { ENABLE_PROPOSED_API, withProposedApi } = require("#/vscode/argv");

const ID = "eliasbenb.pi-vscode-agent";

// The argv.json VS Code writes on first start, with tabs and comments.
const fresh = [
  "// This configuration file allows you to pass permanent command line arguments to VS Code.",
  "//",
  "// NOTE: Changing this file requires a restart of VS Code.",
  "{",
  "\t// Use software rendering instead of hardware accelerated rendering.",
  '\t// "disable-hardware-acceleration": true,',
  "",
  "\t// Allows to disable crash reporting.",
  '\t"enable-crash-reporter": true,',
  "",
  "\t// Unique id used for correlating crash reports sent from this instance.",
  '\t"crash-reporter-id": "00000000-0000-0000-0000-000000000000"',
  "}",
  "",
].join("\n");

test("Pi lists itself in a fresh argv.json and keeps its comments and other arguments", () => {
  const edited = withProposedApi(fresh, ID);
  assert.deepEqual(parse(edited)[ENABLE_PROPOSED_API], [ID]);
  assert.equal(parse(edited)["enable-crash-reporter"], true);
  assert(edited.startsWith(fresh.slice(0, fresh.indexOf('\t"crash-reporter-id"'))), "earlier text is untouched");
  assert.match(edited, /^\t"enable-proposed-api": \[/m, "the file's tab indentation is kept");
  assert.equal(withProposedApi(edited, ID), undefined, "listing Pi twice changes nothing");
});

test("Pi joins an existing list, once, whatever its case", () => {
  const listed = '{\r\n  "enable-proposed-api": ["someone.else"]\r\n}\r\n';
  const edited = withProposedApi(listed, ID);
  assert.deepEqual(parse(edited)[ENABLE_PROPOSED_API], ["someone.else", ID]);
  assert(!/[^\r]\n/.test(edited), "Windows line endings are kept");
  assert.equal(withProposedApi('{ "enable-proposed-api": ["ELIASBENB.Pi-VSCode-Agent"] }', ID), undefined);
});

test("Pi doesn't guess how to fix an argv.json it can't safely edit", () => {
  assert.throws(() => withProposedApi('{ "enable-proposed-api": true }', ID), /must be a list/);
  assert.throws(() => withProposedApi('{ "a": 1, }  oops', ID), /isn't valid JSON/);
  assert.throws(() => withProposedApi("[]", ID), /isn't valid JSON/);
  assert.throws(
    () => withProposedApi('{ "enable-proposed-api": [], "enable-proposed-api": [] }', ID),
    /lists "enable-proposed-api" twice/,
  );
});
