interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  model?: string;
}

interface AssistantMessage {
  provider?: string;
  model?: string;
  stopReason?: string;
  usage?: { cacheWrite?: number };
}

/** VS Code's context meter adds inputTokens and outputTokens, but Pi separates cached input. */
export function chatUsage(usage: Usage | undefined, message: AssistantMessage) {
  if (!usage || message.stopReason === "aborted" || message.stopReason === "error") return;
  const inputTokens = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (message.usage?.cacheWrite ?? 0);
  if (!(inputTokens + (usage.outputTokens ?? 0) > 0)) return;
  // History has no separate model selection. Use the same ID as the model catalogue,
  // not the bare model name or a provider's response alias.
  const model = message.model && message.provider ? `${message.provider}/${message.model}` : usage.model;
  return { ...usage, inputTokens, model };
}
