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
