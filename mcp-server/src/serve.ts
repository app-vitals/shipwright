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
import { createMcpServer } from "./mcp-server.ts";

async function main(): Promise<void> {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("MCP server failed to start:", err);
    process.exit(1);
  });
}
