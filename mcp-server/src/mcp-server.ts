/**
 * mcp-server.ts
 * Build an MCP server that exposes the hand-written read-only tool registry.
 *
 * `tools/list` returns the registry's tools (each `readOnlyHint: true`);
 * `tools/call` validates input against the tool's Zod schema and runs its
 * handler with GET-only upstream readers. The returned server is
 * transport-agnostic — connect it to stdio, Streamable HTTP, or an in-memory
 * transport.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import pkg from "../package.json" with { type: "json" };
import { contextFromEnv } from "./tools/context.ts";
import { ToolInputError } from "./tools/errors.ts";
import {
  registry,
  type ToolContext,
  type ToolModule,
} from "./tools/registry.ts";
import { UpstreamError } from "./upstream/upstream-reader.ts";

export const SERVER_NAME = "shipwright";

export interface CreateMcpServerOptions {
  /** Tools to serve (defaults to the registry). */
  tools?: readonly ToolModule[];
  /** Handler context (defaults to one built from the environment per call). */
  context?: ToolContext | (() => ToolContext);
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

export function createMcpServer(options: CreateMcpServerOptions = {}): Server {
  const tools = options.tools ?? registry;
  const resolveContext = (): ToolContext => {
    const { context } = options;
    if (typeof context === "function") return context();
    return context ?? contextFromEnv();
  };

  const server = new Server(
    { name: SERVER_NAME, version: pkg.version },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: z.toJSONSchema(tool.inputSchema, { io: "input" }) as {
        type: "object";
        [key: string]: unknown;
      },
      annotations: { readOnlyHint: tool.readOnlyHint },
    })),
  }));

  server.setRequestHandler(
    CallToolRequestSchema,
    async (request): Promise<CallToolResult> => {
      const tool = tools.find((t) => t.name === request.params.name);
      if (!tool) return errorResult(`Unknown tool: ${request.params.name}`);

      const parsed = tool.inputSchema.safeParse(request.params.arguments ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map((i) => `${i.path.join(".") || "(input)"}: ${i.message}`)
          .join("; ");
        return errorResult(`Invalid input: ${issues}`);
      }

      try {
        const result = await tool.handler(parsed.data, resolveContext());
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (err) {
        // UpstreamError / ToolInputError messages are safe by construction (no token, host or body).
        if (err instanceof UpstreamError || err instanceof ToolInputError)
          return errorResult(err.message);
        // Operator-side only; the client sees the generic message below.
        console.error(`Tool ${tool.name} failed:`, err);
        return errorResult(`Tool ${tool.name} failed`);
      }
    },
  );

  return server;
}
