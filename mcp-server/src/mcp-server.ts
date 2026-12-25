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
import { chatRegistry } from "./tools/chat/chat-registry.ts";
import {
  CHAT_NEEDS_PERSON,
  CHAT_NOT_ENABLED,
  type ChatToolModule,
  chatPersonFor,
  chatRefusalFor,
  chatToolAnnotations,
} from "./tools/chat/chat-tool-module.ts";
import { contextFromEnv } from "./tools/context.ts";
import { ToolInputError } from "./tools/errors.ts";
import {
  type Identity,
  registry,
  type ToolContext,
  type ToolModule,
} from "./tools/registry.ts";
import type { ChatClient } from "./upstream/chat-client.ts";
import { UpstreamError } from "./upstream/upstream-reader.ts";

export const SERVER_NAME = "shipwright";

export interface CreateMcpServerOptions {
  /** Tools to serve (defaults to the registry). */
  tools?: readonly ToolModule[];
  /** Handler context (defaults to one built from the environment per call). */
  context?: ToolContext | (() => ToolContext);
  /**
   * Admin chat client. Chat tools are listed and callable only when set and
   * the identity is a person whose token carries the chat grant.
   */
  chat?: ChatClient;
  /** Chat tools served when `chat` is set (defaults to the chat registry). */
  chatTools?: readonly ChatToolModule[];
  /**
   * The caller chat tools act for. The HTTP transport always sets it from the
   * request; absent (stdio) means the service identity, which chat refuses.
   */
  identity?: Identity;
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

export function createMcpServer(options: CreateMcpServerOptions = {}): Server {
  const tools = options.tools ?? registry;
  const chatTools = options.chatTools ?? chatRegistry;
  for (const t of chatTools) {
    if (tools.some((r) => r.name === t.name)) {
      throw new Error(`Chat tool name collides with a read tool: ${t.name}`);
    }
  }
  const servedChatTools =
    options.chat && chatPersonFor(options.identity) ? chatTools : [];
  const resolveContext = (): ToolContext => {
    const { context } = options;
    if (typeof context === "function") return context();
    return context ?? contextFromEnv();
  };

  const server = new Server(
    { name: SERVER_NAME, version: pkg.version },
    { capabilities: { tools: {} } },
  );

  const listed = (
    tool: { name: string; description: string; inputSchema: z.ZodObject },
    annotations: Record<string, boolean>,
  ) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: z.toJSONSchema(tool.inputSchema, { io: "input" }) as {
      type: "object";
      [key: string]: unknown;
    },
    annotations,
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      ...tools.map((tool) => listed(tool, { readOnlyHint: tool.readOnlyHint })),
      ...servedChatTools.map((tool) => listed(tool, chatToolAnnotations(tool))),
    ],
  }));

  const parseArgs = (
    schema: z.ZodObject,
    args: unknown,
  ): { data: Record<string, unknown> } | { error: CallToolResult } => {
    const parsed = schema.safeParse(args ?? {});
    if (parsed.success) return { data: parsed.data };
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(input)"}: ${i.message}`)
      .join("; ");
    return { error: errorResult(`Invalid input: ${issues}`) };
  };

  const run = async (
    name: string,
    fn: () => Promise<unknown>,
  ): Promise<CallToolResult> => {
    try {
      const result = await fn();
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (err) {
      // UpstreamError / ToolInputError messages are safe by construction (no token, host or body).
      if (err instanceof UpstreamError || err instanceof ToolInputError)
        return errorResult(err.message);
      // Operator-side only; the client sees the generic message below.
      console.error(`Tool ${name} failed:`, err);
      return errorResult(`Tool ${name} failed`);
    }
  };

  const callChatTool = async (
    tool: ChatToolModule,
    args: unknown,
  ): Promise<CallToolResult> => {
    const chat = options.chat;
    if (!chat) return errorResult(CHAT_NOT_ENABLED);
    // Refused before input parsing and before any upstream request.
    const person = chatPersonFor(options.identity);
    if (!person)
      return errorResult(chatRefusalFor(options.identity) ?? CHAT_NEEDS_PERSON);
    const parsed = parseArgs(tool.inputSchema, args);
    if ("error" in parsed) return parsed.error;
    return run(tool.name, () =>
      tool.handler(parsed.data, { chat, person, now: () => new Date() }),
    );
  };

  server.setRequestHandler(
    CallToolRequestSchema,
    async (request): Promise<CallToolResult> => {
      const { name } = request.params;
      const tool = tools.find((t) => t.name === name);
      if (!tool) {
        const chatTool = chatTools.find((t) => t.name === name);
        if (chatTool) return callChatTool(chatTool, request.params.arguments);
        return errorResult(`Unknown tool: ${name}`);
      }

      const parsed = parseArgs(tool.inputSchema, request.params.arguments);
      if ("error" in parsed) return parsed.error;
      return run(tool.name, () => tool.handler(parsed.data, resolveContext()));
    },
  );

  return server;
}
