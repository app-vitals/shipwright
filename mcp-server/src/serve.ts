/**
 * serve.ts
 * Stdio entry point for the Shipwright read-only MCP server.
 *
 * Launches the registry-backed MCP server over stdio — the standard transport MCP
 * clients (e.g. Claude Code) expect. Upstream credentials are read from the
 * environment when a tool runs.
 *
 *   bun run mcp-server/src/serve.ts
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadChatConfig } from "./config.ts";
import { createMcpServer } from "./mcp-server.ts";
import { chatClientFor } from "./tools/chat/chat-context.ts";

async function main(): Promise<void> {
  // Chat tools are listed when chat is configured, but stdio has no signed-in
  // person, so every chat call is refused.
  const server = createMcpServer({
    chat: chatClientFor(loadChatConfig(process.env)),
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("MCP server failed to start:", err);
    process.exit(1);
  });
}
