const { readFileSync, writeFileSync } = require("node:fs");
const { createServer } = require("node:http");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { WebSocketServer } = require("ws");

const settingsPath = path.join(process.env.PI_AHP_DIR, "settings.json");
const { token, host, port } = JSON.parse(readFileSync(settingsPath, "utf8"));
if (process.argv.some((arg) => arg.includes(token))) throw new Error("Token must not be in argv");
if (port < 1 || port > 65535) throw new Error("The settings file must contain a valid port");
const listenPort = Number(process.argv[process.argv.indexOf("--port") + 1]);
writeFileSync(path.join(process.env.PI_AHP_DIR, "profile-path"), process.env.PI_CODING_AGENT_DIR ?? "");
writeFileSync(path.join(process.env.PI_AHP_DIR, "history-path"), process.env.PI_VSCODE_HISTORY ?? "");
writeFileSync(path.join(process.env.PI_AHP_DIR, "remote"), process.env.PI_VSCODE_REMOTE ?? "");
writeFileSync(path.join(process.env.PI_AHP_DIR, "pid"), String(process.pid));
const server = createServer((_req, res) => res.writeHead(426).end());
const ws = new WebSocketServer({ noServer: true });
const projectSession = "ahp-session:/project-session";
let deleted = false;
server.on("upgrade", (req, socket, head) => {
  if (new URL(req.url, "ws://localhost").searchParams.get("tkn") !== token) {
    socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    return;
  }
  ws.handleUpgrade(req, socket, head, (connection) => {
    connection.on("message", (message) => {
      const { id, method, params } = JSON.parse(message);
      if (method === "listSessions" && params.channel === "ahp-root://") {
        const item = (resource, title, directory) => ({
          resource,
          title,
          provider: "pi",
          workingDirectories: [pathToFileURL(directory).href],
        });
        const items = params.cursor
          ? []
          : [item("ahp-session:/other-session", "Other project", path.dirname(process.cwd()))];
        if (params.cursor === "older" && !deleted) items.push(item(projectSession, "Project session", process.cwd()));
        return connection.send(
          JSON.stringify({ jsonrpc: "2.0", id, result: { items, nextCursor: params.cursor ? undefined : "older" } }),
        );
      }
      if (method === "disposeSession") {
        connection.send(
          JSON.stringify({ jsonrpc: "2.0", method: "root/sessionRemoved", params: { session: params.channel } }),
        );
        if (params.channel !== projectSession)
          return connection.send(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message: "Not found" } }));
        deleted = true;
        return connection.send(JSON.stringify({ jsonrpc: "2.0", id, result: null }));
      }
      if (method !== "initialize" || params.channel !== "ahp-root://") return connection.close();
      connection.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: {
            serverInfo: { name: process.env.PI_TEST_FOREIGN_HOST ? "other-host" : "pi-ahp", version: "0.0.0-test" },
            protocolVersion: "1.1.0",
            defaultDirectory: pathToFileURL(process.cwd()).href,
            snapshots: [{ resource: "ahp-root://", state: { agents: [{ models: [{}] }] } }],
          },
        }),
      );
    });
  });
});
server.listen(listenPort, host, () =>
  process.stderr.write(`pi-ahp listening on ws://${host}:${server.address().port}?token=<token in ${settingsPath}>\n`),
);
process.once("SIGTERM", () => {
  for (const client of ws.clients) client.terminate();
  ws.close();
  server.close(() => process.exit(0));
});
