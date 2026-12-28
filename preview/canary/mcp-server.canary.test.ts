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
  baseUrl = t.mcpUrl,
): Promise<{ res: Response; body: JsonRpc }> {
  const res = await fetch(`${baseUrl}/mcp`, {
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

async function initialize(baseUrl = t.mcpUrl): Promise<JsonRpc> {
  const { res, body } = await rpc(
    "initialize",
    {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "preview-canary", version: "0.0.0" },
    },
    baseUrl,
  );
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
    const { res, body } = await rpc("tools/call", {
      name: "tasks_list",
      arguments: { session: task.session },
    });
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

/** One read and one write chat tool; arguments are valid so only the gate can refuse. */
const CHAT_CALLS = [
  { name: "chat_agents_list", arguments: {} },
  {
    name: "chat_send",
    arguments: {
      agentId: "canary-agent",
      title: "canary",
      text: "canary",
      clientRequestId: "canary",
      wait: 0,
    },
  },
];

/** Chat tool names the service token is listed, and the answer to each call. */
async function probeChat(baseUrl: string) {
  await initialize(baseUrl);
  const listed = await rpc("tools/list", {}, baseUrl);
  expect(listed.res.status).toBe(200);
  const names = (listed.body.result?.tools ?? []).map((tool) => tool.name);
  // The list is real, so "no chat tool in it" means something.
  expect(names).toContain("tasks_list");
  const answers: { isError?: boolean; text: string }[] = [];
  for (const call of CHAT_CALLS) {
    const { res, body } = await rpc("tools/call", call, baseUrl);
    expect(res.status).toBe(200);
    answers.push({
      isError: body.result?.isError,
      text: body.result?.content?.map((c) => c.text).join("") ?? "",
    });
  }
  return { chatTools: names.filter((n) => n.startsWith("chat_")), answers };
}

describe("mcp-server chat canary", () => {
  // Two deployments of one build: the answers differ only by the chat switch.
  it("has no chat tools when chat is off", async () => {
    const { chatTools, answers } = await probeChat(t.mcpChatOffUrl);
    expect(chatTools).toEqual([]);
    for (const answer of answers) {
      expect(answer.isError).toBe(true);
      expect(answer.text).toContain("Chat is not enabled");
    }
  });

  it("refuses the service token when chat is on", async () => {
    const { chatTools, answers } = await probeChat(t.mcpUrl);
    expect(chatTools).toEqual([]);
    for (const answer of answers) {
      expect(answer.isError).toBe(true);
      expect(answer.text).toContain("Chat tools need a signed-in person");
    }
  });
});
