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
): Promise<{ res: Response; body: JsonRpc }> {
  const res = await fetch(`${t.mcpUrl}/mcp`, {
    method: "POST",
    headers: {
      ...MCP_HEADERS,
      ...bearer(t.mcpToken),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  return {
    res,
    body: parseMcpBody(res.headers.get("content-type") ?? "", text) as JsonRpc,
  };
}

async function initialize(): Promise<JsonRpc> {
  const { res, body } = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "preview-canary", version: "0.0.0" },
  });
  expect(res.status).toBe(200);
  return body;
}

afterAll(async () => {
  for (const id of created) await deleteTask(t, id);
});

describe("mcp-server canary", () => {
  it("serves tools/list and the task-store data through tasks_list", async () => {
    const init = await initialize();
    expect(init.result?.serverInfo?.name).toBe("shipwright");
    const listed = await rpc("tools/list", {});
    expect(listed.res.status).toBe(200);
    const tools = listed.body.result?.tools;
    expect(tools?.some((tool) => tool.name === "tasks_list")).toBe(true);

    const task = await createTask(t);
    created.push(task.id);
    const { res, body } = await rpc(
      "tools/call",
      { name: "tasks_list", arguments: { session: task.session } },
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
