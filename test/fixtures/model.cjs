const { createServer } = require("node:http");

// Fake provider on loopback: call read, then stream a reply.
async function fakeModel() {
  let toolResult = "";
  const server = createServer(async (request, response) => {
    try {
      let body = "";
      for await (const part of request) body += part;
      const { messages } = JSON.parse(body);
      const toolMessage = messages.find((message) => message.role === "tool");
      if (toolMessage) toolResult = JSON.stringify(toolMessage.content);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta, finish_reason = null, usage) =>
        response.write(
          `data: ${JSON.stringify({
            id: "local-smoke",
            object: "chat.completion.chunk",
            created: 1,
            model: "local-smoke",
            choices: usage ? [] : [{ index: 0, delta, finish_reason }],
            usage,
          })}\n\n`,
        );
      chunk({ role: "assistant" });
      if (toolMessage) {
        chunk({ content: "Smoke " });
        chunk({ content: "response." });
        chunk({}, "stop");
      } else {
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "call_test",
              type: "function",
              function: { name: "read", arguments: '{"path":"probe.txt"}' },
            },
          ],
        });
        chunk({}, "tool_calls");
      }
      chunk({}, null, {
        prompt_tokens: 2500,
        completion_tokens: 5,
        total_tokens: 2505,
        prompt_tokens_details: { cached_tokens: 1800, cache_write_tokens: 400 },
      });
      response.end("data: [DONE]\n\n");
    } catch {
      response.destroy();
    }
  });
  await new Promise((resolve, reject) => server.on("error", reject).listen(0, "127.0.0.1", resolve));
  return {
    provider: {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      api: "openai-completions",
      apiKey: "unused-fixture-key",
      models: [{ id: "local-smoke" }],
    },
    get toolResult() {
      return toolResult;
    },
    stop: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
module.exports = { fakeModel };
