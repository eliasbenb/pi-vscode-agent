import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

const UNSCRIPTED = [{ text: "That isn't in the script." }];

const textOf = (content) => (typeof content === "string" ? content : content.map((part) => part.text ?? "").join(""));

/**
 * An OpenAI-compatible endpoint on loopback that streams scripted turns, so the demos never call a real model.
 * Each script is `{ prompt, reply }`, where `reply` lists the model's steps: `{ thinking?, tools?, text? }`. A step
 * with `tools` asks Pi to run them, and the next request, carrying their results, gets the next step.
 */
export async function startFakeModel(scripts, { pace = 0.7 } = {}) {
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    const { messages = [], model } = JSON.parse(body);
    const asked = messages.findLastIndex((message) => message.role === "user");
    const prompt = textOf(messages[asked]?.content ?? "");
    const reply = scripts.find((script) => prompt.includes(script.prompt))?.reply ?? UNSCRIPTED;
    const answered = messages.slice(asked).filter((message) => message.role === "assistant").length;
    const step = reply[Math.min(answered, reply.length - 1)];

    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    const send = (choice, usage) =>
      response.write(
        `data: ${JSON.stringify({ id: "demo", object: "chat.completion.chunk", created: 0, model, choices: choice ? [{ index: 0, finish_reason: null, ...choice }] : [], usage })}\n\n`,
      );
    const stream = async (field, text, perWord) => {
      for (const word of text.match(/\S+\s*/g) ?? []) {
        send({ delta: { [field]: word } });
        await delay((1 + Math.random()) * perWord * pace);
      }
    };

    send({ delta: { role: "assistant" } });
    await delay(350 * pace);
    if (step.thinking) await stream("reasoning_content", step.thinking, 18);
    if (step.text) await stream("content", step.text, 22);
    if (step.tools) {
      const calls = step.tools.map(({ name, arguments: input }, index) => ({
        index,
        id: `call_${answered}_${index}`,
        type: "function",
        function: { name, arguments: JSON.stringify(input) },
      }));
      send({ delta: { tool_calls: calls } });
    }
    send({ delta: {}, finish_reason: step.tools ? "tool_calls" : "stop" });
    send(undefined, {
      prompt_tokens: 18_400,
      completion_tokens: 600,
      total_tokens: 19_000,
      prompt_tokens_details: { cached_tokens: 16_000 },
    });
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    stop() {
      server.closeAllConnections();
      server.close();
    },
  };
}
