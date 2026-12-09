import { applyEdits, getNodeValue, modify, parseTree, type ParseError } from "jsonc-parser";
import { PiError } from "#/common";

/** The proposed API that lets an extension add a Chat host to its own window. */
export const PROPOSAL = "remoteAgentHost";
/** The argv.json key listing the extensions VS Code Stable lets use proposed APIs. */
export const ENABLE_PROPOSED_API = "enable-proposed-api";

/** argv.json's text with `extensionId` added to {@link ENABLE_PROPOSED_API}, or undefined if it's already there. */
export function withProposedApi(text: string, extensionId: string) {
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, { allowTrailingComma: true });
  if (errors.length || tree?.type !== "object")
    throw new PiError("VS Code's argv.json isn't valid JSON. Fix it with Preferences: Configure Runtime Arguments.");
  const entries = tree.children?.filter((property) => property.children?.[0]?.value === ENABLE_PROPOSED_API) ?? [];
  if (entries.length > 1)
    throw new PiError(`VS Code's argv.json lists "${ENABLE_PROPOSED_API}" twice. Keep one, then try again.`);
  const node = entries[0]?.children?.[1];
  const listed: unknown = node ? getNodeValue(node) : [];
  if (!Array.isArray(listed))
    throw new PiError(`"${ENABLE_PROPOSED_API}" in VS Code's argv.json must be a list of extension IDs.`);
  const id = extensionId.toLowerCase();
  if (listed.some((entry) => typeof entry === "string" && entry.toLowerCase() === id)) return;
  const formattingOptions = {
    insertSpaces: !/^\t/m.test(text),
    tabSize: 4,
    eol: text.includes("\r\n") ? "\r\n" : "\n",
  };
  const path = node ? [ENABLE_PROPOSED_API, -1] : [ENABLE_PROPOSED_API];
  return applyEdits(text, modify(text, path, node ? extensionId : [extensionId], { formattingOptions }));
}
