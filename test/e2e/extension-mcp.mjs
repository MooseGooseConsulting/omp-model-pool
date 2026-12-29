// A local MCP tool whose call journal is independent of the search guard.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [journal] = process.argv.slice(2);
const tool = {
  name: "search",
  description: "Search a deterministic fixture.",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
  },
};

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result;
  switch (method) {
    case "initialize":
      result = {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "fixture", version: "1" },
      };
      break;
    case "tools/list":
      result = { tools: [tool] };
      break;
    case "tools/call":
      appendFileSync(journal, JSON.stringify(params) + "\n");
      result = { content: [{ type: "text", text: "fixture search reached the MCP handler" }] };
      break;
    default:
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }) + "\n");
      continue;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
