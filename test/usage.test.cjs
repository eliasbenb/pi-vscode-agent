const assert = require("node:assert/strict");
const { test } = require("node:test");
const { chatUsage } = require("#/host/usage");

test("context usage counts cache reads and writes and uses the model picker ID", () => {
  const usage = { inputTokens: 12, outputTokens: 3, cacheReadTokens: 100, model: "response-alias" };
  assert.deepEqual(chatUsage(usage, { provider: "provider", model: "model", usage: { cacheWrite: 20 } }), {
    inputTokens: 132,
    outputTokens: 3,
    cacheReadTokens: 100,
    model: "provider/model",
  });
});

test("uncached usage passes through and missing or failed usage does not reset the meter", () => {
  const usage = { inputTokens: 12, outputTokens: 3, model: "model" };
  assert.deepEqual(chatUsage(usage, {}), usage);
  assert.equal(chatUsage(undefined, {}), undefined);
  assert.equal(chatUsage({ inputTokens: 0, outputTokens: 0 }, {}), undefined);
  assert.equal(chatUsage(usage, { stopReason: "aborted" }), undefined);
  assert.equal(chatUsage(usage, { stopReason: "error" }), undefined);
});
