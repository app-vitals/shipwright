import { afterAll, describe, expect, it } from "bun:test";
import {
  bearer,
  createTask,
  deleteTask,
  loadTargets,
  parseMcpBody,
} from "./client.ts";

const t = loadTargets();
const created: string[] = [];
const sessions: string[] = [];

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

type JsonRpc = {
  result?: {
    content?: { type: string; text: string }[];
    isError?: boolean;
    serverInfo?: { name?: string };
    tools?: { name: string }[];
  };
  error?: { message: string };
};

async function rpc(
  method: string,
  params: unknown,
  sessionId?: string,
): Promise<{ res: Response; body: JsonRpc }> {
  const res = await fetch(`${t.mcpUrl}/mcp`, {
    method: "POST",
    headers: {
      ...MCP_HEADERS,
      ...bearer(t.mcpToken),
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  return {
    res,
    body: parseMcpBody(res.headers.get("content-type") ?? "", text) as JsonRpc,
  };
}

// The session-based server returns an mcp-session-id on initialize; the
// stateless server does not. Track a session only when one is issued.
async function initialize(): Promise<{ sessionId?: string; body: JsonRpc }> {
  const { res, body } = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "preview-canary", version: "0.0.0" },
  });
  expect(res.status).toBe(200);
  const sessionId = res.headers.get("mcp-session-id") ?? undefined;
  if (sessionId) sessions.push(sessionId);
  return { sessionId, body };
}

afterAll(async () => {
  for (const id of created) await deleteTask(t, id);
  for (const sessionId of sessions) {
    await fetch(`${t.mcpUrl}/mcp`, {
      method: "DELETE",
      headers: { ...bearer(t.mcpToken), "mcp-session-id": sessionId },
    }).catch(() => undefined);
  }
});

describe("mcp-server canary", () => {
  it("serves tools/list and the task-store data (stateless server may omit tasks_list)", async () => {
    const { sessionId, body: init } = await initialize();
    const listed = await rpc("tools/list", {}, sessionId);
    expect(listed.res.status).toBe(200);
    const tools = listed.body.result?.tools;
    expect(Array.isArray(tools)).toBe(true);

    // The session-based server must expose tools; the stateless server ships
    // with an empty registry until tasks_list lands.
    if (sessionId) expect(tools?.length ?? 0).toBeGreaterThan(0);

    // Only the stateless server (no mcp-session-id) may skip the data check;
    // a session-based server without tasks_list falls through and fails.
    // TODO(readonly-mcp-server-3.5): remove this fallback once that task
    // registers tasks_list on the stateless server.
    if (!sessionId && !tools?.some((tool) => tool.name === "tasks_list")) {
      expect(init.result?.serverInfo?.name).toBe("shipwright");
      return;
    }

    const task = await createTask(t);
    created.push(task.id);
    const { res, body } = await rpc(
      "tools/call",
      { name: "tasks_list", arguments: { session: task.session } },
      sessionId,
    );
    expect(res.status).toBe(200);
    expect(body.result?.isError).not.toBe(true);
    const text = body.result?.content?.map((c) => c.text).join("") ?? "";
    expect(text).toContain(task.id);
    expect(text).toContain(task.title);
  });

  it("rejects a request without the token", async () => {
    const res = await fetch(`${t.mcpUrl}/mcp`, {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "preview-canary", version: "0.0.0" },
        },
      }),
    });
    expect(res.status).toBe(401);
  });
});
