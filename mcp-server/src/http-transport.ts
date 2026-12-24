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
import { getIdentity } from "./auth.ts";
import { type CreateMcpServerOptions, createMcpServer } from "./mcp-server.ts";
import { contextFromEnv } from "./tools/context.ts";
import type { ToolContext } from "./tools/registry.ts";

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
    const identity = getIdentity(c);
    const { context } = options;
    // Layer the caller's identity over the base context without evaluating
    // its lazy getters (the prototype chain keeps them lazy).
    const withIdentity = (): ToolContext =>
      Object.create(
        typeof context === "function"
          ? context()
          : (context ?? contextFromEnv()),
        { identity: { value: identity, enumerable: true } },
      );
    // Chat tools act for the request's identity only; a static `identity`
    // option can never stand in for the caller.
    const server = createMcpServer({
      ...options,
      identity,
      context: withIdentity,
    });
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
