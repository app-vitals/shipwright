/**
 * http-transport.ts
 * Mounts the MCP protocol over stateless Streamable HTTP on a Hono app.
 *
 * Every POST /mcp builds its own server and transport (no session id, JSON
 * responses) and discards them when the response is produced, so any replica
 * can serve any request and nothing is held between requests. GET and DELETE
 * have no session or stream to act on and answer 405.
 */

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Hono } from "hono";
import { type CreateMcpServerOptions, createMcpServer } from "./mcp-server.ts";

const MCP_PATH = "/mcp";

const methodNotAllowed = (): Response =>
  Response.json(
    {
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed." },
      id: null,
    },
    { status: 405, headers: { allow: "POST" } },
  );

export function mountMcpHttpTransport(
  app: Hono,
  options: CreateMcpServerOptions = {},
): void {
  app.post(MCP_PATH, async (c) => {
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const server = createMcpServer(options);
    await server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw);
    } finally {
      await server.close();
    }
  });

  app.get(MCP_PATH, methodNotAllowed);
  app.delete(MCP_PATH, methodNotAllowed);
}
