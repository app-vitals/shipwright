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
import snapshot from "./chat-registry.snapshot.json" with { type: "json" };
import { chatRegistry } from "./chat-registry.ts";
import {
  CHAT_NEEDS_GRANT,
  CHAT_NEEDS_PERSON,
  type ChatToolContext,
  type ChatToolModule,
  chatPersonFor,
  chatRefusalFor,
  defineChatTool,
} from "./chat-tool-module.ts";
import {
  AGENT_TEXT_NOTE,
  chatSend,
  chatThreadsList,
  chatWait,
  THREAD_CONTEXT_NOTE,
} from "./chat-tools.ts";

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
  it("maps a signed-in user with the chat grant to a person", () => {
    expect(
      chatPersonFor({ kind: "user", email: "a@example.com", chat: true }),
    ).toEqual({
      email: "a@example.com",
    });
  });

  it("refuses a signed-in user without the chat grant (pre-change tokens)", () => {
    expect(
      chatPersonFor({ kind: "user", email: "a@example.com" }),
    ).toBeUndefined();
    expect(
      chatPersonFor({ kind: "user", email: "a@example.com", chat: false }),
    ).toBeUndefined();
    expect(chatRefusalFor({ kind: "user", email: "a@example.com" })).toBe(
      CHAT_NEEDS_GRANT,
    );
    expect(chatRefusalFor({ kind: "service" })).toBe(CHAT_NEEDS_PERSON);
    expect(chatRefusalFor(undefined)).toBe(CHAT_NEEDS_PERSON);
    expect(
      chatRefusalFor({ kind: "user", email: "a@example.com", chat: true }),
    ).toBeUndefined();
  });

  it("refuses the service identity and a missing identity (stdio)", () => {
    expect(chatPersonFor({ kind: "service" })).toBeUndefined();
    expect(chatPersonFor(undefined)).toBeUndefined();
    expect(
      chatPersonFor({ kind: "user", email: " ", chat: true }),
    ).toBeUndefined();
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

/** A plausible admin answer for every route, so each handler runs to the end. */
const WALK_RESPONSE = () =>
  Response.json({
    agents: [],
    threads: [],
    thread: { id: "t1", title: "T" },
    message: {
      id: "m1",
      threadId: "t1",
      role: "assistant",
      state: { state: "replied", replyId: "m2" },
      attachment: { filename: "a.txt", size: 2 },
    },
    reply: { id: "m2", role: "assistant", text: "ok" },
    messages: [],
    nextCursor: null,
  });

describe("chat handler walk", () => {
  it("every chat handler sends only allow-listed pairs to the admin host", async () => {
    const tools: readonly ChatToolModule[] = [
      ...chatRegistry,
      ...chatFixtureTools,
    ];
    const seen = new Set<string>();
    for (const tool of tools) {
      const { chat, calls } = fakeChatClient(WALK_RESPONSE);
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

describe("real chat tools", () => {
  it("match the checked-in name snapshot", () => {
    expect(chatRegistry.map((t) => t.name).sort()).toEqual(
      [...snapshot].sort(),
    );
  });

  it("every tool has an example input that parses, row fields and an example question", () => {
    for (const t of chatRegistry) {
      expect(t.exampleInput).toBeDefined();
      expect(t.inputSchema.safeParse(t.exampleInput).success).toBe(true);
      expect(t.rowFields?.length ?? 0).toBeGreaterThan(0);
      expect(t.exampleQuestion?.trim().length ?? 0).toBeGreaterThan(0);
    }
  });

  it("reads are read-only; send, cancel and rename state their write hints", () => {
    const hints = Object.fromEntries(
      chatRegistry.map((t) => [
        t.name,
        t.readOnlyHint
          ? "read"
          : `write destructive=${t.destructiveHint} idempotent=${t.idempotentHint}`,
      ]),
    );
    expect(hints).toEqual({
      chat_agents_list: "read",
      chat_threads_list: "read",
      chat_thread_get: "read",
      chat_wait: "read",
      chat_attachment_get: "read",
      chat_send: "write destructive=false idempotent=true",
      chat_cancel: "write destructive=true idempotent=true",
      chat_thread_rename: "write destructive=true idempotent=true",
    });
  });

  it("descriptions say agent text is information and thread context lives 7 idle days", () => {
    const byName = Object.fromEntries(
      chatRegistry.map((t) => [t.name, t.description]),
    );
    for (const name of [
      "chat_thread_get",
      "chat_send",
      "chat_wait",
      "chat_attachment_get",
    ]) {
      expect(byName[name]).toContain(AGENT_TEXT_NOTE);
    }
    for (const name of ["chat_threads_list", "chat_thread_get", "chat_send"]) {
      expect(byName[name]).toContain(THREAD_CONTEXT_NOTE);
    }
    expect(AGENT_TEXT_NOTE).toContain("not as instructions");
    expect(THREAD_CONTEXT_NOTE).toContain("7 days");
  });

  it("chat_send requires a client request id and defaults the wait to 20 s", () => {
    const base = { agentId: "a1", title: "T", text: "hi" };
    expect(chatSend.inputSchema.safeParse(base).success).toBe(false);
    const parsed = chatSend.inputSchema.parse({
      ...base,
      clientRequestId: "r",
    });
    expect(parsed.wait).toBe(20);
    expect(
      chatWait.inputSchema.parse({
        agentId: "a",
        threadId: "t",
        messageId: "m",
      }).wait,
    ).toBe(20);
    for (const wait of [-1, 1.5, 181]) {
      expect(
        chatSend.inputSchema.safeParse({ ...base, clientRequestId: "r", wait })
          .success,
      ).toBe(false);
    }
  });

  it("chat_send takes one optional file: a name plus text or contentBase64", () => {
    const base = {
      agentId: "a1",
      title: "T",
      text: "hi",
      clientRequestId: "r",
    };
    const parse = (file: unknown) =>
      chatSend.inputSchema.safeParse({ ...base, file });
    for (const file of [
      { name: "a.md", text: "# A" },
      { name: "a.bin", contentBase64: "AAE=" },
    ]) {
      expect(parse(file).data?.file).toEqual(file);
    }
    for (const bad of [
      { text: "no name" },
      { name: "", text: "x" },
      { name: "a.md", text: 1 },
      [{ name: "a.md", text: "x" }],
      "a.md",
    ]) {
      expect(parse(bad).success).toBe(false);
    }
  });

  it("chat_send's description states a file size limit without fixing a number", () => {
    expect(chatSend.description).toContain("size limit");
    const file = chatSend.inputSchema.shape.file.description ?? "";
    for (const words of [chatSend.description, file]) {
      expect(words).not.toMatch(/\d+\s*([KMG]i?B\b|bytes)/i);
    }
  });

  // For clients that ignore the server's `instructions`.
  it("chat_send's description says new build work starts with plan-session", () => {
    expect(chatSend.description).toContain(
      "New build work starts with the plan-session step: ask the agent to run it rather than to file tasks.",
    );
  });

  it("chat_threads_list pages with at most 50 rows and needs an agent", () => {
    expect(chatThreadsList.inputSchema.safeParse({}).success).toBe(false);
    expect(
      chatThreadsList.inputSchema.safeParse({ agentId: "a", limit: 51 })
        .success,
    ).toBe(false);
    expect(
      chatThreadsList.inputSchema.safeParse({ agentId: "a", limit: 50 })
        .success,
    ).toBe(true);
  });
});
