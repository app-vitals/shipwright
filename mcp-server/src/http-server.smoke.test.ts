/**
 * Smoke test for http-server.ts. The server passes an idle timeout above the
 * longest chat wait to the socket (checked through an injected serve, so no
 * test waits tens of real seconds; config.unit.test.ts pins the timeout above
 * the maximum wait). A real Bun.serve() boot then carries a short chat_send
 * wait over the real Streamable HTTP transport end to end.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { idleTimeoutSeconds } from "./config.ts";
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
const app = createApp({
  oauth: { publicUrl: PUBLIC, signingKey: KEY },
  tools: [],
  chat: admin.chat,
  chatTools: chatRegistry,
});
const server = startHttpServer({
  port: 0,
  maxWaitSeconds: 45,
  fetch: app.fetch,
});
afterAll(() => server.stop(true));

describe("idle timeout", () => {
  it("the socket's idle timeout is set above the maximum chat wait", () => {
    const seen: { port: number; idleTimeout: number }[] = [];
    const fake = {} as ReturnType<typeof Bun.serve>;
    const started = startHttpServer({
      port: 4321,
      maxWaitSeconds: 45,
      fetch: app.fetch,
      serve: (o) => {
        seen.push({ port: o.port, idleTimeout: o.idleTimeout });
        expect(o.fetch).toBe(app.fetch);
        return fake;
      },
    });
    expect(started).toBe(fake);
    expect(seen).toEqual([{ port: 4321, idleTimeout: idleTimeoutSeconds(45) }]);
    expect(seen[0]?.idleTimeout).toBeGreaterThan(45);
  });
});

describe("real HTTP boot", () => {
  it("a chat wait over the real transport completes", async () => {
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
            clientRequestId: "req-wait",
            wait: 2,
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
    expect(elapsed).toBeGreaterThanOrEqual(2_000);
  }, 8_000);
});
