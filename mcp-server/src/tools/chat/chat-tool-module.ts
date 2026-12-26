/**
 * tools/chat/chat-tool-module.ts
 * The chat tool type: the MCP server's write path, kept apart from the
 * read-only tools in tools/tool-module.ts.
 *
 * A chat tool's context holds only the admin chat client, the acting person
 * and a clock: no task-store or metrics reader. A read tool's context
 * (ToolContext) holds no chat client. Read tools keep their literal
 * `readOnlyHint: true`; a chat tool is either read-only or states its
 * destructive and idempotent hints.
 *
 * Chat always acts for a signed-in person whose token carries the chat grant
 * (approved on the consent page). The server builds the context only after
 * chatPersonFor() has turned the caller's identity into a person, so the
 * service token, the stdio transport and a token without the grant (every
 * token issued before the grant existed) are refused before any upstream
 * request, and are listed no chat tools.
 */

import type { z } from "zod";
import type { ChatClient, ChatPerson } from "../../upstream/chat-client.ts";
import type { Identity } from "../tool-module.ts";

/** What a chat handler may touch: the chat client, the person, a clock. */
export interface ChatToolContext {
  chat: ChatClient;
  person: ChatPerson;
  now: () => Date;
}

/** Read-only, or a write with its destructive and idempotent hints stated. */
export type ChatToolHints =
  | { readOnlyHint: true }
  | { readOnlyHint: false; destructiveHint: boolean; idempotentHint: boolean };

export type ChatToolModule<S extends z.ZodObject = z.ZodObject> =
  ChatToolHints & {
    name: string;
    /** Model-facing: say what the tool does and when to use it. */
    description: string;
    inputSchema: S;
    /** Valid sample input, used by the chat handler walk test. Defaults to `{}`. */
    exampleInput?: z.input<S>;
    /** Fields on each row the tool returns. */
    rowFields?: readonly string[];
    /** One request a user might make that this tool serves. */
    exampleQuestion?: string;
    /**
     * Method syntax so a module with a specific schema fits the
     * `ChatToolModule` list; the context type still has to be ChatToolContext.
     */
    handler(args: z.output<S>, ctx: ChatToolContext): Promise<unknown>;
  };

/** Identity helper that keeps the schema type inferred for the handler. */
export function defineChatTool<S extends z.ZodObject>(
  tool: ChatToolModule<S>,
): ChatToolModule<S> {
  return tool;
}

/** Returned for a chat tool call when chat is not configured. */
export const CHAT_NOT_ENABLED = "Chat is not enabled on this server.";

/** Returned for a chat tool call without a signed-in person. */
export const CHAT_NEEDS_PERSON =
  "Chat tools need a signed-in person: the service token and the stdio transport cannot use them.";

/** Returned for a chat tool call by a person whose token has no chat grant. */
export const CHAT_NEEDS_GRANT =
  "This connection has no chat grant. Reconnect and approve chat on the consent page to use chat tools.";

/**
 * The person a chat call acts for, or undefined for the service identity,
 * stdio, or a person whose token carries no chat grant.
 */
export function chatPersonFor(
  identity: Identity | undefined,
): ChatPerson | undefined {
  if (identity?.kind !== "user" || identity.chat !== true) return undefined;
  const email = identity.email?.trim();
  return email ? { email } : undefined;
}

/** Why a chat call is refused for this identity, or undefined when allowed. */
export function chatRefusalFor(
  identity: Identity | undefined,
): string | undefined {
  if (chatPersonFor(identity)) return undefined;
  return identity?.kind === "user" && identity.chat !== true
    ? CHAT_NEEDS_GRANT
    : CHAT_NEEDS_PERSON;
}

/** MCP tool annotations for a chat tool. */
export function chatToolAnnotations(tool: ChatToolHints): ChatToolHints {
  return tool.readOnlyHint
    ? { readOnlyHint: true }
    : {
        readOnlyHint: false,
        destructiveHint: tool.destructiveHint,
        idempotentHint: tool.idempotentHint,
      };
}
