/**
 * Real-socket smoke test for http-server.ts: a chat_send that waits 40
 * seconds over the real Streamable HTTP transport completes and is not cut by
 * the server's idle timeout (Bun's default closes a silent connection after
 * about 10 seconds). A real Bun.serve() boot is needed because the idle
 * timeout only exists on a real socket. Note: Bun 1.5 on loopback was seen
 * not to apply the idle timeout to a POST whose body was sent, so this test
 * guards the end-to-end wait rather than proving the default would cut it;
 * config.unit.test.ts pins the idle timeout above the maximum wait.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { startHttpServer } from "./http-server.ts";
import { createApp } from "./index.ts";
import { deriveSigningKey, signAccessToken } from "./oauth/index.ts";
import { fakeChatAdmin, MCP_HEADERS } from "./testing.ts";
import { chatRegistry } from "./tools/chat/chat-registry.ts";

const PUBLIC = "https://mcp.example.com";
const KEY = deriveSigningKey({
  SHIPWRIGHT_MCP_SERVER_SIGNING_KEY: "k".repeat(40),
});

const admin = fakeChatAdmin({ now: Date.now, replyAfterMs: null });
const server = startHttpServer({
  port: 0,
  maxWaitSeconds: 45,
  fetch: createApp({
    oauth: { publicUrl: PUBLIC, signingKey: KEY },
    tools: [],
    chat: admin.chat,
    chatTools: chatRegistry,
  }).fetch,
});
afterAll(() => server.stop(true));

describe("real HTTP boot", () => {
  it("a 40-second chat wait completes and is not cut by the server", async () => {
    const token = signAccessToken(KEY, {
      sub: "user-1",
      email: "a@example.com",
      admin: true,
      aud: `${PUBLIC}/mcp`,
    });
    const started = Date.now();
    const res = await fetch(`http://localhost:${server.port}/mcp`, {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "chat_send",
          arguments: {
            agentId: "agent-1",
            title: "Release status",
            text: "Is the release blocked?",
            clientRequestId: "req-40s",
            wait: 40,
          },
        },
      }),
    });
    const elapsed = Date.now() - started;
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { content: { text: string }[]; isError?: boolean };
    };
    expect(body.result.isError).toBeUndefined();
    const out = JSON.parse(body.result.content[0]?.text ?? "{}");
    expect(out).toMatchObject({ state: "working", reply: null });
    expect(elapsed).toBeGreaterThanOrEqual(40_000);
  }, 70_000);
});
