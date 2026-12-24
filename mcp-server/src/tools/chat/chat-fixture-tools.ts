/**
 * Chat test fixtures: one read and three writes over the chat client, used to
 * prove hints, registration gating and service-identity refusal. Not part of
 * the chat registry; tests pass them in explicitly.
 */

import { z } from "zod";
import { type ChatToolModule, defineChatTool } from "./chat-tool-module.ts";

const threadRef = { agentId: z.string(), threadId: z.string() };

export const chatFixtureThreads = defineChatTool({
  name: "chat_fixture_threads",
  description: "Test fixture: list an agent's threads.",
  inputSchema: z.object({ agentId: z.string().default("a1") }),
  readOnlyHint: true,
  exampleInput: { agentId: "a1" },
  handler: async ({ agentId }, ctx) =>
    ctx.chat.listThreads(ctx.person, agentId),
});

export const chatFixtureSend = defineChatTool({
  name: "chat_fixture_send",
  description: "Test fixture: send a message into a thread.",
  inputSchema: z.object({
    ...threadRef,
    text: z.string(),
    clientRequestId: z.string(),
  }),
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  exampleInput: {
    agentId: "a1",
    threadId: "t1",
    text: "hi",
    clientRequestId: "r1",
  },
  handler: async ({ agentId, threadId, text, clientRequestId }, ctx) =>
    ctx.chat.send(ctx.person, agentId, threadId, { text, clientRequestId }),
});

export const chatFixtureRename = defineChatTool({
  name: "chat_fixture_rename",
  description: "Test fixture: rename a thread.",
  inputSchema: z.object({ ...threadRef, title: z.string() }),
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  exampleInput: { agentId: "a1", threadId: "t1", title: "New" },
  handler: async ({ agentId, threadId, title }, ctx) =>
    ctx.chat.renameThread(ctx.person, agentId, threadId, title),
});

export const chatFixtureCancel = defineChatTool({
  name: "chat_fixture_cancel",
  description: "Test fixture: cancel the reply to a message.",
  inputSchema: z.object({ ...threadRef, messageId: z.string() }),
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  exampleInput: { agentId: "a1", threadId: "t1", messageId: "m1" },
  handler: async ({ agentId, threadId, messageId }, ctx) =>
    ctx.chat.cancel(ctx.person, agentId, threadId, messageId),
});

export const chatFixtureTools: readonly ChatToolModule[] = [
  chatFixtureThreads,
  chatFixtureSend,
  chatFixtureRename,
  chatFixtureCancel,
];
