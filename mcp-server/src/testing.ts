/** Shared helpers for MCP smoke tests. */
import type { ToolContext } from "./tools/registry.ts";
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
