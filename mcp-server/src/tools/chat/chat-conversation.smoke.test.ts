/**
 * Smoke coverage for the real chat tools through `tools/call` against a
 * stateful fake admin chat API: start and continue threads as the signed-in
 * person, wait for replies with an injected clock, idempotent sends,
 * attachments, refusals and the result size cap.
 */

import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../../mcp-server.ts";
import {
  type FakeChatAdminOptions,
  fakeChatAdmin,
  fakeTime,
} from "../../testing.ts";
import { chatRegistry } from "./chat-registry.ts";

const USER = { kind: "user", email: "a@example.com", chat: true } as const;

function setup(options: Partial<FakeChatAdminOptions> = {}, time = fakeTime()) {
  const admin = fakeChatAdmin({
    now: time.now,
    ...options,
    client: { now: time.now, sleep: time.sleep, ...options.client },
  });
  const server = createMcpServer({
    tools: [],
    chat: admin.chat,
    chatTools: chatRegistry,
    identity: USER,
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const ready = Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  const call = async (name: string, args: Record<string, unknown>) => {
    await ready;
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { text: string }[]).map((c) => c.text).join("");
    return {
      isError: r.isError === true,
      text,
      json: () => JSON.parse(text) as Record<string, unknown>,
    };
  };
  return { admin, call, time };
}

const paths = (calls: { method: string; url: string }[]) =>
  calls.map((c) => `${c.method} ${new URL(c.url).pathname}`);

const NEW_THREAD = {
  agentId: "agent-1",
  title: "Release status",
  text: "Is the release blocked?",
  clientRequestId: "req-1",
};

describe("chat_send", () => {
  it("starts a thread naming the signed-in person and returns ids, state and link", async () => {
    const { admin, call } = setup({ replyAfterMs: null });
    const r = await call("chat_send", { ...NEW_THREAD, wait: 0 });
    expect(r.isError).toBe(false);
    const out = r.json();
    expect(out).toMatchObject({
      agentId: "agent-1",
      threadId: expect.stringMatching(/^thread-/),
      messageId: expect.stringMatching(/^msg-/),
      state: "working",
      reply: null,
      created: true,
      link: expect.stringContaining("/admin/chat/agent-1/threads/"),
    });
    expect(paths(admin.calls)).toEqual([
      "POST /chat-api/agents/agent-1/threads",
    ]);
    expect(admin.calls[0]?.headers["x-chat-person-email"]).toBe(
      "a@example.com",
    );
    expect(admin.calls[0]?.body).toEqual({
      title: "Release status",
      text: "Is the release blocked?",
      clientRequestId: "req-1",
    });
  });

  it("returns the reply when the agent answers within the wait", async () => {
    const { call, time } = setup({ replyAfterMs: 5_000 });
    const start = time.now();
    const out = (await call("chat_send", { ...NEW_THREAD, wait: 20 })).json();
    expect(out.state).toBe("replied");
    expect(out.reply).toMatchObject({
      role: "assistant",
      text: "Not blocked.",
    });
    expect(time.now() - start).toBe(5_000);
  });

  it("without a reply in the wait returns working and no reply; chat_wait later returns it", async () => {
    const { admin, call, time } = setup({ replyAfterMs: 30_000 });
    const start = time.now();
    const sent = (await call("chat_send", { ...NEW_THREAD, wait: 10 })).json();
    expect(sent.state).toBe("working");
    expect(sent.reply).toBeNull();
    expect(time.now() - start).toBe(10_000);
    const polls = admin.calls.length;

    const waited = (
      await call("chat_wait", {
        agentId: "agent-1",
        threadId: sent.threadId,
        messageId: sent.messageId,
        wait: 45,
      })
    ).json();
    expect(waited.state).toBe("replied");
    expect(waited.reply).toMatchObject({ text: "Not blocked." });
    expect(waited.messageId).toBe(sent.messageId);
    expect(admin.calls.length).toBeGreaterThan(polls);
    for (const p of paths(admin.calls.slice(1))) {
      expect(p).toBe(
        `GET /chat-api/agents/agent-1/threads/${sent.threadId}/messages/${sent.messageId}`,
      );
    }
  });

  it("the default wait is 20 seconds", async () => {
    const { call, time } = setup({ replyAfterMs: null });
    const start = time.now();
    const out = (await call("chat_send", NEW_THREAD)).json();
    expect(out.state).toBe("working");
    expect(time.now() - start).toBe(20_000);
  });

  it("never waits beyond the server's maximum", async () => {
    const { call, time } = setup({
      replyAfterMs: null,
      client: { maxWaitSeconds: 5 },
    });
    const start = time.now();
    await call("chat_send", { ...NEW_THREAD, wait: 120 });
    expect(time.now() - start).toBe(5_000);
  });

  it("the same client request id returns the same message id", async () => {
    for (const continuing of [false, true]) {
      const { admin, call } = setup({ replyAfterMs: null });
      let args: Record<string, unknown> = { ...NEW_THREAD, wait: 0 };
      if (continuing) {
        const first = (await call("chat_send", args)).json();
        args = {
          agentId: "agent-1",
          threadId: first.threadId,
          text: "And the docs?",
          clientRequestId: "req-2",
          wait: 0,
        };
      }
      const a = (await call("chat_send", args)).json();
      const b = (await call("chat_send", args)).json();
      expect(b.messageId).toBe(a.messageId);
      expect(b.threadId).toBe(a.threadId);
      expect(admin.messages.size).toBe(continuing ? 2 : 1);
    }
  });

  it("continues an existing thread", async () => {
    const { admin, call } = setup({ replyAfterMs: 0 });
    const first = (await call("chat_send", { ...NEW_THREAD, wait: 0 })).json();
    const next = (
      await call("chat_send", {
        agentId: "agent-1",
        threadId: first.threadId,
        text: "Thanks",
        clientRequestId: "req-2",
      })
    ).json();
    expect(next).toMatchObject({
      threadId: first.threadId,
      state: "replied",
      created: false,
    });
    expect(paths(admin.calls)).toContain(
      `POST /chat-api/agents/agent-1/threads/${first.threadId}/messages`,
    );
  });

  it("needs exactly one of title and threadId, before any upstream request", async () => {
    const { admin, call } = setup();
    const neither = await call("chat_send", {
      agentId: "agent-1",
      text: "hi",
      clientRequestId: "r",
    });
    const both = await call("chat_send", {
      ...NEW_THREAD,
      threadId: "thread-9",
    });
    for (const r of [neither, both]) {
      expect(r.isError).toBe(true);
      expect(r.text).toContain("title");
    }
    expect(admin.calls).toEqual([]);
  });

  it("requires a client request id", async () => {
    const { admin, call } = setup();
    const { clientRequestId: _omit, ...args } = NEW_THREAD;
    const r = await call("chat_send", args);
    expect(r.isError).toBe(true);
    expect(r.text).toContain("clientRequestId");
    expect(admin.calls).toEqual([]);
  });
});

describe("reading and managing threads", () => {
  it("chat_agents_list, chat_threads_list and chat_thread_get pass through the admin's rows", async () => {
    const { admin, call } = setup({ replyAfterMs: 0 });
    const sent = (await call("chat_send", { ...NEW_THREAD, wait: 0 })).json();

    const agents = (await call("chat_agents_list", {})).json();
    expect(agents.data).toEqual([
      expect.objectContaining({ id: "agent-1", sendAllowed: true }),
    ]);

    const threads = (
      await call("chat_threads_list", {
        agentId: "agent-1",
        q: "release",
        activitySince: "2026-01-01T00:00:00Z",
        limit: 5,
      })
    ).json();
    expect(threads.data).toEqual([
      expect.objectContaining({ id: sent.threadId, title: "Release status" }),
    ]);
    const listUrl = new URL(admin.calls.at(-1)?.url ?? "");
    expect(Object.fromEntries(listUrl.searchParams)).toEqual({
      q: "release",
      activitySince: "2026-01-01T00:00:00Z",
      limit: "5",
    });

    const thread = (
      await call("chat_thread_get", {
        agentId: "agent-1",
        threadId: sent.threadId,
        limit: 10,
      })
    ).json();
    expect(thread.thread).toMatchObject({ id: sent.threadId });
    expect(thread.link).toContain(`/threads/${sent.threadId}`);
    expect(thread.data).toEqual([
      expect.objectContaining({
        id: sent.messageId,
        authorEmail: "a@example.com",
      }),
    ]);
  });

  it("chat_threads_list and chat_thread_get pass cursor upstream and nextCursor back", async () => {
    const { admin, call } = setup({ replyAfterMs: null });
    const sent = (await call("chat_send", { ...NEW_THREAD, wait: 0 })).json();
    const lastQuery = () =>
      Object.fromEntries(new URL(admin.calls.at(-1)?.url ?? "").searchParams);

    const first = (
      await call("chat_threads_list", { agentId: "agent-1" })
    ).json();
    expect(lastQuery()).toEqual({});
    expect(first.nextCursor).toBe("c1");
    const next = (
      await call("chat_threads_list", { agentId: "agent-1", cursor: "c1" })
    ).json();
    expect(lastQuery()).toEqual({ cursor: "c1" });
    expect(next.nextCursor).toBeNull();

    const ref = { agentId: "agent-1", threadId: sent.threadId };
    const firstMessages = (await call("chat_thread_get", ref)).json();
    expect(lastQuery()).toEqual({});
    expect(firstMessages.nextCursor).toBe("c1");
    const older = (
      await call("chat_thread_get", { ...ref, cursor: "c1" })
    ).json();
    expect(lastQuery()).toEqual({ cursor: "c1" });
    expect(older.nextCursor).toBeNull();
  });

  it("chat_thread_rename and chat_cancel reach their routes", async () => {
    const { admin, call } = setup({ replyAfterMs: null });
    const sent = (await call("chat_send", { ...NEW_THREAD, wait: 0 })).json();
    const renamed = (
      await call("chat_thread_rename", {
        agentId: "agent-1",
        threadId: sent.threadId,
        title: "Release blockers",
      })
    ).json();
    expect(renamed.thread).toMatchObject({ title: "Release blockers" });
    const cancelled = (
      await call("chat_cancel", {
        agentId: "agent-1",
        threadId: sent.threadId,
        messageId: sent.messageId,
      })
    ).json();
    expect(cancelled.state).toBe("cancelled");
    expect(paths(admin.calls).slice(1)).toEqual([
      `PATCH /chat-api/agents/agent-1/threads/${sent.threadId}`,
      `POST /chat-api/agents/agent-1/threads/${sent.threadId}/messages/${sent.messageId}/cancel`,
    ]);
  });

  it("an oversize thread returns the newest messages, a truncated flag and the link", async () => {
    const { admin, call } = setup();
    const texts = Array.from(
      { length: 30 },
      (_, i) => `m${i} ${"x".repeat(9_000)}`,
    );
    const ref = admin.seedThread(texts);
    const r = (await call("chat_thread_get", ref)).json();
    expect(r.truncated).toBe(true);
    expect(r.link).toContain(`/threads/${ref.threadId}`);
    const data = r.data as { text: string }[];
    expect(data.length).toBeGreaterThan(0);
    expect(data.length).toBeLessThan(30);
    expect(data[0]?.text.startsWith("m29 ")).toBe(true);
    expect(JSON.stringify(r).length).toBeLessThanOrEqual(100_000);
  });

  it("a thread whose newest message alone is oversize returns it with its text cut", async () => {
    const { admin, call } = setup();
    const ref = admin.seedThread(["z".repeat(150_000)]);
    const r = await call("chat_thread_get", ref);
    const out = r.json();
    const data = out.data as { text: string; textTruncated?: boolean }[];
    expect(data).toHaveLength(1);
    expect(data[0]?.textTruncated).toBe(true);
    expect(data[0]?.text.length).toBeGreaterThan(0);
    expect(out.truncated).toBe(true);
    expect((out.notes as string[]).join(" ")).toContain(
      "newest item's text was cut",
    );
    expect(out.link).toContain(`/threads/${ref.threadId}`);
    expect(Buffer.byteLength(r.text)).toBeLessThanOrEqual(100_000);
  });

  it("an oversize reply is cut with a truncated flag and the link", async () => {
    const { call } = setup({
      replyAfterMs: 0,
      replyText: "y".repeat(150_000),
    });
    const r = await call("chat_send", { ...NEW_THREAD, wait: 5 });
    const out = r.json();
    expect(out.truncated).toBe(true);
    expect(out.link).toEqual(expect.any(String));
    expect((out.reply as { text: string }).text.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(r.text)).toBeLessThanOrEqual(100_000);
  });
});

describe("chat_attachment_get", () => {
  it("refuses a person's attachment without calling the attachment route", async () => {
    const { admin, call } = setup();
    const ref = admin.seedAttachment(
      "user",
      "notes.txt",
      new TextEncoder().encode("secret"),
    );
    const r = await call("chat_attachment_get", ref);
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Only an agent's attachments");
    expect(paths(admin.calls)).toEqual([
      `GET /chat-api/agents/agent-1/threads/${ref.threadId}/messages/${ref.messageId}`,
    ]);
  });

  it("returns an agent's small text attachment inline", async () => {
    const { admin, call } = setup();
    const ref = admin.seedAttachment(
      "assistant",
      "report.md",
      new TextEncoder().encode("# Report\nAll green."),
    );
    const out = (await call("chat_attachment_get", ref)).json();
    expect(out).toMatchObject({
      filename: "report.md",
      inline: true,
      text: "# Report\nAll green.",
      size: 19,
    });
  });

  it("returns name, size and link for a large or binary attachment", async () => {
    const { admin, call } = setup();
    const big = admin.seedAttachment(
      "assistant",
      "big.log",
      new Uint8Array(10),
      500_000,
    );
    const bigOut = (await call("chat_attachment_get", big)).json();
    expect(bigOut).toMatchObject({
      filename: "big.log",
      size: 500_000,
      inline: false,
      link: expect.stringContaining(big.threadId),
    });
    expect(paths(admin.calls).some((p) => p.endsWith("/attachment"))).toBe(
      false,
    );

    const bin = admin.seedAttachment(
      "assistant",
      "chart.png",
      new Uint8Array([137, 80, 78, 71, 0, 1]),
    );
    const binOut = (await call("chat_attachment_get", bin)).json();
    expect(binOut).toMatchObject({ inline: false, size: 6 });
    expect(binOut.text).toBeUndefined();
  });
});

describe("upstream refusals reach the client as safe readable messages", () => {
  const cases: [string, number, unknown, string][] = [
    [
      "no access",
      404,
      { error: "Agent not found" },
      "not found, or you do not have access to it: Agent not found",
    ],
    [
      "suspended account",
      403,
      { error: "Sending is blocked: the agent's account is suspended" },
      "not allowed: Sending is blocked: the agent's account is suspended",
    ],
    [
      "rate limit",
      429,
      {
        error: "Too many messages: at most 30 per minute",
        retryAfterSeconds: 12,
      },
      "rate limited: Too many messages: at most 30 per minute: retry after 12 seconds",
    ],
    [
      "body too large",
      413,
      { error: "Message is too long" },
      "too large: Message is too long",
    ],
  ];
  for (const [label, status, body, message] of cases) {
    it(label, async () => {
      const { call } = setup({ refuse: { status, body } });
      const r = await call("chat_send", { ...NEW_THREAD, wait: 0 });
      expect(r.isError).toBe(true);
      expect(r.text).toBe(
        `admin-chat upstream returned status ${status}: ${message}`,
      );
      expect(r.text).not.toContain("chat-key");
      expect(r.text).not.toContain("admin.test");
    });
  }
});
