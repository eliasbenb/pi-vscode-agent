// Keeps a staged VS Code open for finding selectors. POST an async function body to :9339; it gets `app`, `page`,
// and `human`, and whatever it returns comes back as the response.
import { createServer } from "node:http";
import { log } from "./env.mjs";
import { Human } from "./human.mjs";
import { setStage } from "./stage.mjs";

const stage = await setStage();
const { app, page } = await stage.openShowcase();
const human = new Human(page);
const AsyncFunction = (async () => {}).constructor;

createServer(async (request, response) => {
  try {
    let body = "";
    for await (const part of request) body += part;
    const result = await new AsyncFunction("app", "page", "human", body)(app, page, human);
    response.end(typeof result === "string" ? result : JSON.stringify(result, null, 2));
  } catch (error) {
    response.writeHead(500).end(String(error?.stack ?? error));
  }
}).listen(9339, "0.0.0.0", () => log("Listening on :9339"));
