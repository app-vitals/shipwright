import { describe, expect, it } from "bun:test";
import { bearer, loadTargets, parseMcpBody } from "./client.ts";

const t = loadTargets();

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

const INITIALIZE_PARAMS = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "preview-canary", version: "0.0.0" },
};

type JsonRpc = {
  result?: { tools?: { name: string }[]; serverInfo?: { name: string } };
  error?: { message: string };
};

// The server is stateless: every POST stands alone, with no session id.
async function rpc(
  method: string,
  params: unknown,
): Promise<{ res: Response; body: JsonRpc }> {
  const res = await fetch(`${t.mcpUrl}/mcp`, {
    method: "POST",
    headers: { ...MCP_HEADERS, ...bearer(t.mcpToken) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  return {
    res,
    body: parseMcpBody(res.headers.get("content-type") ?? "", text) as JsonRpc,
  };
}

describe("mcp-server canary", () => {
  it("initializes without issuing a session id, with the token", async () => {
    const { res, body } = await rpc("initialize", INITIALIZE_PARAMS);
    expect(res.status).toBe(200);
    expect(res.headers.get("mcp-session-id")).toBeNull();
    expect(body.error).toBeUndefined();
    expect(body.result?.serverInfo?.name).toBe("shipwright");
  });

  it("answers tools/list on a standalone request", async () => {
    const { res, body } = await rpc("tools/list", {});
    expect(res.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(Array.isArray(body.result?.tools)).toBe(true);
  });

  it("rejects a request without the token", async () => {
    const res = await fetch(`${t.mcpUrl}/mcp`, {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: INITIALIZE_PARAMS,
      }),
    });
    expect(res.status).toBe(401);
  });
});
