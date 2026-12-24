import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { fakeChatClient, fakeContext } from "../../testing.ts";
import {
  CHAT_API_ROUTES,
  isAllowedChatRequest,
} from "../../upstream/chat-client.ts";
import { contextFromEnv } from "../context.ts";
import type { ToolContext } from "../tool-module.ts";
import { chatFixtureTools } from "./chat-fixture-tools.ts";
import { chatRegistry } from "./chat-registry.ts";
import {
  type ChatToolContext,
  type ChatToolModule,
  chatPersonFor,
  defineChatTool,
} from "./chat-tool-module.ts";

// ── Type-level separation (checked by `tsc --noEmit`) ─────────────────────
type HasKey<T, K extends PropertyKey> = K extends keyof T ? true : false;
const readHasChat: HasKey<ToolContext, "chat"> = false;
const chatHasTaskStore: HasKey<ChatToolContext, "taskStore"> = false;
const chatHasMetrics: HasKey<ChatToolContext, "metrics"> = false;

function typeOnlyChecks(read: ToolContext, chat: ChatToolContext): void {
  // @ts-expect-error a read tool's context has no chat client
  void read.chat;
  // @ts-expect-error a chat tool's context has no task-store reader
  void chat.taskStore;
  // @ts-expect-error a chat tool's context has no metrics reader
  void chat.metrics;
  defineChatTool({
    name: "x",
    description: "d",
    inputSchema: z.object({}),
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    // @ts-expect-error a chat handler cannot be typed to take the read context
    handler: async (_args, ctx: ToolContext) => ctx.taskStore.get("/x"),
  });
  // @ts-expect-error a write tool must state destructive and idempotent hints
  defineChatTool({
    name: "y",
    description: "d",
    inputSchema: z.object({}),
    readOnlyHint: false,
    handler: async () => null,
  });
}
void typeOnlyChecks;

describe("context separation", () => {
  it("type-level flags are false", () => {
    expect([readHasChat, chatHasTaskStore, chatHasMetrics]).toEqual([
      false,
      false,
      false,
    ]);
  });

  it("read contexts carry no chat client at runtime", () => {
    const fetchImpl = (async () =>
      Response.json({})) as unknown as typeof fetch;
    for (const ctx of [contextFromEnv(), fakeContext(fetchImpl)]) {
      expect("chat" in ctx).toBe(false);
    }
  });
});

describe("chatPersonFor", () => {
  it("maps a signed-in user to a person", () => {
    expect(chatPersonFor({ kind: "user", email: "a@example.com" })).toEqual({
      email: "a@example.com",
    });
  });

  it("refuses the service identity and a missing identity (stdio)", () => {
    expect(chatPersonFor({ kind: "service" })).toBeUndefined();
    expect(chatPersonFor(undefined)).toBeUndefined();
    expect(chatPersonFor({ kind: "user", email: " " })).toBeUndefined();
  });
});

describe("chat registry", () => {
  it("has unique names and hints that state reads and writes", () => {
    for (const list of [chatRegistry, chatFixtureTools]) {
      const names = list.map((t) => t.name);
      expect(new Set(names).size).toBe(names.length);
      for (const t of list) {
        if (t.readOnlyHint) continue;
        expect(typeof t.destructiveHint).toBe("boolean");
        expect(typeof t.idempotentHint).toBe("boolean");
      }
    }
  });

  it("fixture tools carry the expected hints", () => {
    const hints = Object.fromEntries(
      chatFixtureTools.map((t) => [
        t.name,
        t.readOnlyHint
          ? { readOnlyHint: true }
          : {
              readOnlyHint: false,
              destructiveHint: t.destructiveHint,
              idempotentHint: t.idempotentHint,
            },
      ]),
    );
    expect(hints).toEqual({
      chat_fixture_threads: { readOnlyHint: true },
      chat_fixture_send: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
      chat_fixture_rename: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
      },
      chat_fixture_cancel: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
      },
    });
  });
});

describe("chat handler walk", () => {
  it("every chat handler sends only allow-listed pairs to the admin host", async () => {
    const tools: readonly ChatToolModule[] = [
      ...chatRegistry,
      ...chatFixtureTools,
    ];
    const seen = new Set<string>();
    for (const tool of tools) {
      const { chat, calls } = fakeChatClient();
      const ctx: ChatToolContext = {
        chat,
        person: { email: "a@example.com" },
        now: () => new Date("2026-01-01T00:00:00Z"),
      };
      await tool.handler(tool.inputSchema.parse(tool.exampleInput ?? {}), ctx);
      expect(calls.length).toBeGreaterThan(0);
      for (const c of calls) {
        const url = new URL(c.url);
        expect(url.origin).toBe("http://admin.test");
        expect(isAllowedChatRequest(c.method, url.pathname)).toBe(true);
        expect(c.headers["x-chat-person-email"]).toBe("a@example.com");
        seen.add(c.method);
      }
    }
    expect([...seen].sort()).toEqual(["GET", "PATCH", "POST"]);
    expect(CHAT_API_ROUTES.length).toBeGreaterThan(0);
  });
});
