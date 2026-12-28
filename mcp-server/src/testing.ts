/** Shared helpers for MCP smoke tests. */
import type { ToolContext } from "./tools/registry.ts";
import { ChatClient } from "./upstream/chat-client.ts";
import { MetricsReader, TaskStoreReader } from "./upstream/upstream-reader.ts";

export const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

export function fakeContext(fetchImpl: typeof fetch): ToolContext {
  return {
    taskStore: new TaskStoreReader({
      baseUrl: "http://task-store.test",
      token: "ts-token",
      fetchImpl,
    }),
    metrics: new MetricsReader({
      baseUrl: "http://metrics.test",
      token: "m-token",
      fetchImpl,
    }),
    now: () => new Date("2026-01-01T00:00:00Z"),
  };
}

export function rpc(
  app: { request: (p: string, i: RequestInit) => Response | Promise<Response> },
  id: number,
  method: string,
  params: unknown,
  extraHeaders: Record<string, string> = {},
) {
  return app.request("/mcp", {
    method: "POST",
    headers: { ...MCP_HEADERS, ...extraHeaders },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

export interface RecordedChatCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

/** A chat client against a fake admin (http://admin.test) that records every request. */
export function fakeChatClient(
  respond: (call: RecordedChatCall) => Response = () =>
    Response.json({ ok: true }),
): { chat: ChatClient; calls: RecordedChatCall[] } {
  const calls: RecordedChatCall[] = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const call: RecordedChatCall = {
      url: String(url),
      method: init.method ?? "GET",
      headers: { ...(init.headers as Record<string, string>) },
      ...(init.body !== undefined
        ? { body: JSON.parse(String(init.body)) }
        : {}),
    };
    calls.push(call);
    return respond(call);
  }) as unknown as typeof fetch;
  return {
    chat: new ChatClient({
      baseUrl: "http://admin.test",
      key: "chat-key",
      fetchImpl,
    }),
    calls,
  };
}

export interface FakeChatAdminOptions {
  /** Clock the fake reads to decide whether a reply has arrived (epoch ms). */
  now: () => number;
  /** ms after a send at which the agent replies; null never replies. */
  replyAfterMs?: number | null;
  /** Refuse every request with this status and JSON body. */
  refuse?: { status: number; body: unknown };
  /** Reply text (default "Not blocked."). */
  replyText?: string;
  /** Extra ChatClient config (sleep, maxInFlight, maxWaitSeconds, ...). */
  client?: Partial<ConstructorParameters<typeof ChatClient>[0]>;
}

interface FakeMessage {
  id: string;
  threadId: string;
  role: "user" | "assistant";
  text: string;
  authorEmail: string | null;
  createdAtMs: number;
  attachment: { filename: string; size: number | null } | null;
  cancelled?: boolean;
}

/** The admin chat API's file shape; unknown fields are ignored, as it does. */
interface FakeInlineFile {
  name: string;
  text?: string;
  contentBase64?: string;
}

/** A send or start body, with the admin's refusals for a bad file or no text. */
function readSendBody(body: { text?: string; file?: FakeInlineFile }) {
  const refuse = (error: string) => ({
    refusal: Response.json({ error }, { status: 400 }),
  });
  const { file, text = "" } = body;
  if (!file) {
    return text.trim()
      ? { attachment: null, bytes: undefined }
      : refuse("text is required unless a file is sent");
  }
  const name = file.name.trim();
  if (!name) return refuse("file.name is required");
  if ((file.text === undefined) === (file.contentBase64 === undefined)) {
    return refuse("file needs exactly one of text or contentBase64");
  }
  const bytes = new Uint8Array(
    file.text !== undefined
      ? Buffer.from(file.text, "utf-8")
      : Buffer.from(file.contentBase64 ?? "", "base64"),
  );
  return { attachment: { filename: name, size: bytes.byteLength }, bytes };
}

/**
 * A stateful fake admin chat API (http://admin.test) for smoke tests: starts
 * threads, stores messages (idempotent by clientRequestId per person) and their
 * inline file, answers message state from an injected clock, and records every
 * request.
 */
export function fakeChatAdmin(options: FakeChatAdminOptions) {
  const calls: RecordedChatCall[] = [];
  const threads = new Map<
    string,
    { id: string; agentId: string; title: string }
  >();
  const messages = new Map<string, FakeMessage>();
  const byRequestId = new Map<
    string,
    { threadId: string; messageId: string }
  >();
  const attachments = new Map<string, Uint8Array>();
  let seq = 0;
  const link = (agentId: string, threadId: string) =>
    `https://admin.example.com/admin/chat/${agentId}/threads/${threadId}`;
  const replyFor = (m: FakeMessage): FakeMessage | null => {
    if (m.role !== "user" || m.cancelled) return null;
    const after = options.replyAfterMs;
    if (after === null || after === undefined) return null;
    if (options.now() - m.createdAtMs < after) return null;
    return {
      id: `${m.id}-reply`,
      threadId: m.threadId,
      role: "assistant",
      text: options.replyText ?? "Not blocked.",
      authorEmail: null,
      createdAtMs: m.createdAtMs + after,
      attachment: null,
    };
  };
  const project = (m: FakeMessage) => {
    const reply = replyFor(m);
    return {
      id: m.id,
      threadId: m.threadId,
      role: m.role,
      text: m.text,
      authorEmail: m.authorEmail,
      origin: m.role === "user" ? "mcp" : null,
      attachment: m.attachment,
      ...(m.role === "user"
        ? {
            state: m.cancelled
              ? { state: "cancelled", replyId: null }
              : reply
                ? { state: "replied", replyId: reply.id }
                : { state: "working", phase: "thinking" },
          }
        : {}),
    };
  };
  const messageBody = (m: FakeMessage, agentId: string) => {
    const reply = replyFor(m);
    return {
      message: project(m),
      reply: reply ? project(reply) : null,
      link: link(agentId, m.threadId),
    };
  };
  const store = (m: Omit<FakeMessage, "id">): FakeMessage => {
    const message = { ...m, id: `msg-${++seq}` };
    messages.set(message.id, message);
    return message;
  };
  const threadBody = (t: { id: string; agentId: string; title: string }) => ({
    ...t,
    origin: "mcp",
    link: link(t.agentId, t.id),
  });

  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const call: RecordedChatCall = {
      url: String(url),
      method: init.method ?? "GET",
      headers: { ...(init.headers as Record<string, string>) },
      ...(init.body !== undefined
        ? { body: JSON.parse(String(init.body)) }
        : {}),
    };
    calls.push(call);
    if (options.refuse) {
      return Response.json(options.refuse.body, {
        status: options.refuse.status,
      });
    }
    const email = call.headers["x-chat-person-email"] ?? null;
    const body = (call.body ?? {}) as Record<string, string> & {
      file?: FakeInlineFile;
    };
    const parts = new URL(call.url).pathname.split("/").slice(2);
    const [, agentId, , threadId, , messageId, tail] = parts;
    const key = `${email}\0${body.clientRequestId}`;
    const route = `${call.method} ${parts.length}${tail ? ` ${tail}` : ""}`;
    // Pages: the first page points on with "c1"; a page asked for by cursor is the last.
    const firstPageCursor = () =>
      new URL(call.url).searchParams.has("cursor") ? null : "c1";
    switch (route) {
      case "GET 1":
        return Response.json({
          agents: [
            {
              id: "agent-1",
              name: "Coding agent",
              accountId: "acct-1",
              sendAllowed: true,
              sendBlockedReason: null,
            },
          ],
        });
      case "GET 3":
        return Response.json({
          threads: [...threads.values()].map(threadBody),
          nextCursor: firstPageCursor(),
        });
      case "POST 3": {
        const seen = byRequestId.get(key);
        if (seen) {
          const t = threads.get(seen.threadId);
          const m = messages.get(seen.messageId);
          if (t && m) {
            return Response.json(
              { thread: threadBody(t), message: project(m) },
              { status: 200 },
            );
          }
        }
        const read = readSendBody(body);
        if ("refusal" in read) return read.refusal;
        const t = {
          id: `thread-${++seq}`,
          agentId: agentId as string,
          title: body.title ?? "",
        };
        threads.set(t.id, t);
        const m = store({
          threadId: t.id,
          role: "user",
          text: body.text ?? "",
          authorEmail: email,
          createdAtMs: options.now(),
          attachment: read.attachment,
        });
        if (read.bytes) attachments.set(m.id, read.bytes);
        byRequestId.set(key, { threadId: t.id, messageId: m.id });
        return Response.json(
          { thread: threadBody(t), message: project(m) },
          { status: 201 },
        );
      }
      case "GET 4": {
        const t = threads.get(threadId as string);
        if (!t)
          return Response.json({ error: "Thread not found" }, { status: 404 });
        const list = [...messages.values()]
          .filter((m) => m.threadId === t.id)
          .reverse()
          .map(project);
        return Response.json({
          thread: threadBody(t),
          messages: list,
          nextCursor: firstPageCursor(),
        });
      }
      case "PATCH 4": {
        const t = threads.get(threadId as string);
        if (!t)
          return Response.json({ error: "Thread not found" }, { status: 404 });
        t.title = body.title ?? t.title;
        return Response.json({ thread: threadBody(t) });
      }
      case "POST 5": {
        const seen = byRequestId.get(key);
        const old = seen && messages.get(seen.messageId);
        if (old) return Response.json(messageBody(old, agentId as string));
        const read = readSendBody(body);
        if ("refusal" in read) return read.refusal;
        const m = store({
          threadId: threadId as string,
          role: "user",
          text: body.text ?? "",
          authorEmail: email,
          createdAtMs: options.now(),
          attachment: read.attachment,
        });
        if (read.bytes) attachments.set(m.id, read.bytes);
        byRequestId.set(key, { threadId: m.threadId, messageId: m.id });
        const { reply: _none, ...sent } = messageBody(m, agentId as string);
        return Response.json(sent, { status: 201 });
      }
      case "GET 6": {
        const m = messages.get(messageId as string);
        if (!m)
          return Response.json({ error: "Message not found" }, { status: 404 });
        return Response.json(messageBody(m, agentId as string));
      }
      case "POST 7 cancel": {
        const m = messages.get(messageId as string);
        if (!m)
          return Response.json({ error: "Message not found" }, { status: 404 });
        m.cancelled = true;
        return Response.json(messageBody(m, agentId as string));
      }
      case "GET 7 attachment": {
        const bytes = attachments.get(messageId as string);
        if (!bytes)
          return Response.json({ error: "No attachment" }, { status: 404 });
        return new Response(bytes.slice(), {
          headers: {
            "content-disposition": `attachment; filename="${messages.get(messageId as string)?.attachment?.filename}"`,
          },
        });
      }
      default:
        return Response.json({ error: "unexpected" }, { status: 500 });
    }
  }) as unknown as typeof fetch;

  return {
    chat: new ChatClient({
      baseUrl: "http://admin.test",
      key: "chat-key",
      fetchImpl,
      ...options.client,
    }),
    calls,
    messages,
    /** Stored attachment bytes by message id. */
    attachments,
    /** Add a message with an attachment (user or assistant) to a new thread. */
    seedAttachment(
      role: "user" | "assistant",
      filename: string,
      bytes: Uint8Array,
      size: number | null = bytes.byteLength,
    ): { agentId: string; threadId: string; messageId: string } {
      const t = { id: `thread-${++seq}`, agentId: "agent-1", title: "Files" };
      threads.set(t.id, t);
      const m = store({
        threadId: t.id,
        role,
        text: "here",
        authorEmail: role === "user" ? "a@example.com" : null,
        createdAtMs: options.now(),
        attachment: { filename, size },
      });
      attachments.set(m.id, bytes);
      return { agentId: t.agentId, threadId: t.id, messageId: m.id };
    },
    /** Add a thread with the given user message texts, oldest first. */
    seedThread(texts: readonly string[]): {
      agentId: string;
      threadId: string;
    } {
      const t = { id: `thread-${++seq}`, agentId: "agent-1", title: "Long" };
      threads.set(t.id, t);
      for (const text of texts) {
        store({
          threadId: t.id,
          role: "user",
          text,
          authorEmail: "a@example.com",
          createdAtMs: options.now(),
          attachment: null,
        });
      }
      return { agentId: t.agentId, threadId: t.id };
    },
  };
}

/** Injected clock and sleep: sleeping advances the clock, no real time passes. */
export function fakeTime(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
}
