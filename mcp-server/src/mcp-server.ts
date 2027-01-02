/**
 * mcp-server.ts
 * Build an MCP server that exposes the hand-written read-only tool registry.
 *
 * `instructions` (sent at initialize) is the Shipwright overview for the tools
 * that connection is served (see instructions.ts).
 *
 * `tools/list` returns the registry's tools (each `readOnlyHint: true`);
 * `tools/call` validates input against the tool's Zod schema and runs its
 * handler with GET-only upstream readers. The returned server is
 * transport-agnostic — connect it to stdio, Streamable HTTP, or an in-memory
 * transport.
 *
 * An account owner or member (a signed-in person who is not a platform admin,
 * admitted only with member sign-in on) is served the chat tools only: read
 * tools are not listed, and a call to one is refused before input parsing and
 * before any read context or upstream reader is built, because read tools read
 * with the server's own credential and are not scoped per person. `whoami` is
 * the one exception: callable but not listed, answered from the identity alone.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import pkg from "../package.json" with { type: "json" };
import { buildInstructions } from "./instructions.ts";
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
import { memberWhoami, whoamiTool } from "./tools/identity-tools.ts";
import {
  type Identity,
  registry,
  type ToolContext,
  type ToolModule,
} from "./tools/registry.ts";
import { isMember } from "./tools/tool-module.ts";
import type { ChatClient } from "./upstream/chat-client.ts";
import { UpstreamError } from "./upstream/upstream-reader.ts";

export const SERVER_NAME = "shipwright";

/** Returned for a read tool call by an account owner or member. */
export const MEMBER_READ_TOOL_REFUSED =
  "This tool is not available: connections signed in by account owners and members can use only the chat tools.";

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
  const member = isMember(options.identity);
  const listedTools = member ? [] : tools;
  // Exactly the tools tools/list returns, so instructions name no others.
  const servedNames = new Set(
    [...listedTools, ...servedChatTools].map((t) => t.name),
  );
  const resolveContext = (): ToolContext => {
    const { context } = options;
    if (typeof context === "function") return context();
    return context ?? contextFromEnv();
  };

  const server = new Server(
    { name: SERVER_NAME, version: pkg.version },
    {
      capabilities: { tools: {} },
      instructions: buildInstructions(servedNames),
    },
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
      ...listedTools.map((tool) =>
        listed(tool, { readOnlyHint: tool.readOnlyHint }),
      ),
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
      console.error("Tool %s failed:", name, err);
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

  // A member never reaches resolveContext(): no read context, no reader.
  const callAsMember = async (
    tool: ToolModule,
    args: unknown,
  ): Promise<CallToolResult> => {
    const identity = options.identity;
    if (tool.name !== whoamiTool.name || identity?.kind !== "user") {
      return errorResult(MEMBER_READ_TOOL_REFUSED);
    }
    const parsed = parseArgs(tool.inputSchema, args);
    if ("error" in parsed) return parsed.error;
    return run(tool.name, async () =>
      memberWhoami(parsed.data, identity, () => new Date()),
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
      if (member) return callAsMember(tool, request.params.arguments);

      const parsed = parseArgs(tool.inputSchema, request.params.arguments);
      if ("error" in parsed) return parsed.error;
      return run(tool.name, () => tool.handler(parsed.data, resolveContext()));
    },
  );

  return server;
}
