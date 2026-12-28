/**
 * Smoke test for http-server.ts. The server passes an idle timeout above the
 * longest chat wait to the socket (checked through an injected serve, so no
 * test boots a real socket or waits tens of real seconds; config.unit.test.ts
 * pins the timeout above the maximum wait).
 */

import { describe, expect, it } from "bun:test";
import { idleTimeoutSeconds } from "./config.ts";
import { startHttpServer } from "./http-server.ts";
import { createApp } from "./index.ts";
import { deriveSigningKey } from "./oauth/index.ts";
import { fakeChatAdmin } from "./testing.ts";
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
