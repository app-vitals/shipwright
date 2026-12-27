/**
 * Smoke coverage for the chat write path: chat tools are listed only when chat
 * is configured and the caller holds the chat grant, carry read/write hints,
 * and are refused for the service identity (service token, stdio) and for a
 * person without the grant before any upstream request.
 */

import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { createApp } from "../../index.ts";
import {
  type CreateMcpServerOptions,
  createMcpServer,
} from "../../mcp-server.ts";
import { deriveSigningKey, signAccessToken } from "../../oauth/index.ts";
import { fakeChatClient, fakeContext, rpc } from "../../testing.ts";
import { echoTool } from "../fixture-tool.ts";
import { defineTool } from "../tool-module.ts";
import { chatFixtureTools } from "./chat-fixture-tools.ts";
import {
  CHAT_NEEDS_GRANT,
  CHAT_NEEDS_PERSON,
  CHAT_NOT_ENABLED,
  defineChatTool,
} from "./chat-tool-module.ts";

const readCalls: string[] = [];
const readFetch = (async (url: string) => {
  readCalls.push(String(url));
  return Response.json({ id: "t1" });
}) as unknown as typeof fetch;

async function connect(options: CreateMcpServerOptions) {
  const server = createMcpServer(options);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

const text = (r: Record<string, unknown>) =>
  (r.content as { text: string }[]).map((c) => c.text).join("");

// Platform admins (real tokens always carry the admin flag; a person without
// it is an account owner or member, who is served chat tools only).
const USER = {
  kind: "user",
  email: "a@example.com",
  admin: true,
  chat: true,
} as const;
const NO_GRANT = { kind: "user", email: "a@example.com", admin: true } as const;
const SEND_ARGS = {
  agentId: "a1",
  threadId: "t1",
  text: "hi",
  clientRequestId: "r1",
};

describe("chat tools/list", () => {
  it("lists no chat tools when chat is not configured", async () => {
    const { client, close } = await connect({
      tools: [echoTool],
      chatTools: chatFixtureTools,
      context: fakeContext(readFetch),
    });
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["fixture_echo"]);
    await close();
  });

  for (const [label, identity] of [
    ["stdio (no identity)", undefined],
    ["service identity", { kind: "service" } as const],
    ["a person without the chat grant", NO_GRANT],
  ] as const) {
    it(`${label}: lists no chat tools even when chat is configured`, async () => {
      const { chat } = fakeChatClient();
      const { client, close } = await connect({
        tools: [echoTool],
        chat,
        chatTools: chatFixtureTools,
        context: fakeContext(readFetch),
        ...(identity ? { identity } : {}),
      });
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(["fixture_echo"]);
      await close();
    });
  }

  it("lists chat tools with read and write hints when configured", async () => {
    const { chat } = fakeChatClient();
    const { client, close } = await connect({
      tools: [echoTool],
      chat,
      chatTools: chatFixtureTools,
      context: fakeContext(readFetch),
      identity: USER,
    });
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(
      tools.map((t) => [t.name, t.annotations]),
    );
    expect(Object.keys(byName).sort()).toEqual(
      [
        "chat_fixture_cancel",
        "chat_fixture_rename",
        "chat_fixture_send",
        "chat_fixture_threads",
        "fixture_echo",
      ].sort(),
    );
    expect(byName.fixture_echo).toEqual({ readOnlyHint: true });
    expect(byName.chat_fixture_threads).toEqual({ readOnlyHint: true });
    expect(byName.chat_fixture_send).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(byName.chat_fixture_rename).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    });
    expect(byName.chat_fixture_cancel).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    });
    await close();
  });

  it("refuses a chat tool name that collides with a read tool", () => {
    const clash = defineChatTool({
      name: echoTool.name,
      description: "d",
      inputSchema: z.object({}),
      readOnlyHint: true,
      handler: async () => null,
    });
    expect(() =>
      createMcpServer({ tools: [echoTool], chatTools: [clash] }),
    ).toThrow("fixture_echo");
  });
});

describe("chat tools/call (in-memory)", () => {
  it("says chat is not enabled when it is not configured", async () => {
    const { client, close } = await connect({
      tools: [echoTool],
      chatTools: chatFixtureTools,
      identity: USER,
    });
    const r = await client.callTool({
      name: "chat_fixture_send",
      arguments: SEND_ARGS,
    });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe(CHAT_NOT_ENABLED);
    await close();
  });

  for (const [label, identity] of [
    ["stdio (no identity)", undefined],
    ["service identity", { kind: "service" } as const],
  ] as const) {
    it(`${label}: every chat tool is refused before any upstream request`, async () => {
      const { chat, calls } = fakeChatClient();
      const { client, close } = await connect({
        chat,
        chatTools: chatFixtureTools,
        ...(identity ? { identity } : {}),
      });
      for (const tool of chatFixtureTools) {
        const r = await client.callTool({
          name: tool.name,
          arguments: (tool.exampleInput ?? {}) as Record<string, unknown>,
        });
        expect(r.isError).toBe(true);
        expect(text(r)).toBe(CHAT_NEEDS_PERSON);
      }
      expect(calls).toEqual([]);
      await close();
    });
  }

  it("a person without the chat grant is refused on every chat tool before any upstream request", async () => {
    const { chat, calls } = fakeChatClient();
    const { client, close } = await connect({
      chat,
      chatTools: chatFixtureTools,
      identity: NO_GRANT,
    });
    for (const tool of chatFixtureTools) {
      const r = await client.callTool({
        name: tool.name,
        arguments: (tool.exampleInput ?? {}) as Record<string, unknown>,
      });
      expect(r.isError).toBe(true);
      expect(text(r)).toBe(CHAT_NEEDS_GRANT);
    }
    expect(calls).toEqual([]);
    await close();
  });

  it("a signed-in person reaches the admin chat API as themselves", async () => {
    const { chat, calls } = fakeChatClient();
    const { client, close } = await connect({
      chat,
      chatTools: chatFixtureTools,
      identity: USER,
    });
    const r = await client.callTool({
      name: "chat_fixture_send",
      arguments: SEND_ARGS,
    });
    expect(r.isError).toBeUndefined();
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "POST /chat-api/agents/a1/threads/t1/messages",
    ]);
    expect(calls[0]?.headers["x-chat-person-email"]).toBe("a@example.com");
    await close();
  });

  it("chat handlers see only chat, person and clock; read handlers never see chat", async () => {
    const seen: Record<string, string[]> = {};
    const chatProbe = defineChatTool({
      name: "chat_probe",
      description: "d",
      inputSchema: z.object({}),
      readOnlyHint: true,
      handler: async (_a, ctx) => {
        seen.chat = Object.keys(ctx).sort();
        return null;
      },
    });
    const readProbe = defineTool({
      name: "read_probe",
      description: "d",
      inputSchema: z.object({}),
      readOnlyHint: true,
      handler: async (_a, ctx) => {
        seen.read = ["chat" in ctx ? "chat" : "no-chat"];
        return null;
      },
    });
    const { chat } = fakeChatClient();
    const { client, close } = await connect({
      tools: [readProbe],
      chat,
      chatTools: [chatProbe],
      context: fakeContext(readFetch),
      identity: USER,
    });
    await client.callTool({ name: "chat_probe", arguments: {} });
    await client.callTool({ name: "read_probe", arguments: {} });
    expect(seen).toEqual({
      chat: ["chat", "now", "person"],
      read: ["no-chat"],
    });
    await close();
  });
});

describe("chat tools over HTTP", () => {
  const TOKEN = "inbound-token";
  const PUBLIC = "https://mcp.example.com";
  const KEY = deriveSigningKey({
    SHIPWRIGHT_MCP_SERVER_SIGNING_KEY: "k".repeat(40),
  });
  const build = (chatConfigured: boolean) => {
    const fake = fakeChatClient();
    const app = createApp({
      token: TOKEN,
      oauth: { publicUrl: PUBLIC, signingKey: KEY },
      tools: [echoTool],
      ...(chatConfigured ? { chat: fake.chat } : {}),
      chatTools: chatFixtureTools,
      context: fakeContext(readFetch),
    });
    return { app, calls: fake.calls };
  };
  const call = async (
    app: ReturnType<typeof createApp>,
    bearer: string,
    name: string,
    args: Record<string, unknown>,
  ) => {
    const res = await rpc(
      app,
      1,
      "tools/call",
      { name, arguments: args },
      { authorization: `Bearer ${bearer}` },
    );
    return (await res.json()) as {
      result: { content: { text: string }[]; isError?: boolean };
    };
  };
  const userToken = (chat = true) =>
    signAccessToken(KEY, {
      sub: "user-1",
      email: "a@example.com",
      admin: true,
      chat,
      aud: `${PUBLIC}/mcp`,
    });

  it("service token is refused on every chat tool before any upstream request", async () => {
    const { app, calls } = build(true);
    for (const tool of chatFixtureTools) {
      const body = await call(
        app,
        TOKEN,
        tool.name,
        (tool.exampleInput ?? {}) as Record<string, unknown>,
      );
      expect(body.result.isError).toBe(true);
      expect(body.result.content[0]?.text).toBe(CHAT_NEEDS_PERSON);
    }
    expect(calls).toEqual([]);
  });

  it("a signed-in user can call a chat tool", async () => {
    const { app, calls } = build(true);
    const body = await call(app, userToken(), "chat_fixture_send", SEND_ARGS);
    expect(body.result.isError).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it("tools/list and /mcp/tools omit chat tools when chat is off", async () => {
    const { app } = build(false);
    const res = await rpc(
      app,
      2,
      "tools/list",
      {},
      {
        authorization: `Bearer ${TOKEN}`,
      },
    );
    const body = (await res.json()) as {
      result: { tools: { name: string }[] };
    };
    expect(body.result.tools.map((t) => t.name)).toEqual(["fixture_echo"]);
    const listing = (await (
      await app.request("/mcp/tools", {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
    ).json()) as { tools: { name: string }[] };
    expect(listing.tools.map((t) => t.name)).toEqual(["fixture_echo"]);
  });

  it("a user token without the chat grant is refused before any upstream request", async () => {
    const { app, calls } = build(true);
    const body = await call(
      app,
      userToken(false),
      "chat_fixture_send",
      SEND_ARGS,
    );
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0]?.text).toBe(CHAT_NEEDS_GRANT);
    expect(calls).toEqual([]);
  });

  it("/mcp/tools includes chat tools when chat is on, only for a granted caller", async () => {
    const { app } = build(true);
    const names = async (bearer: string) =>
      (
        (await (
          await app.request("/mcp/tools", {
            headers: { authorization: `Bearer ${bearer}` },
          })
        ).json()) as { tools: { name: string }[] }
      ).tools.map((t) => t.name);
    expect(await names(userToken())).toContain("chat_fixture_send");
    expect(await names(userToken(false))).toEqual(["fixture_echo"]);
    expect(await names(TOKEN)).toEqual(["fixture_echo"]);
  });

  it("an identity passed to createApp cannot override the caller's", async () => {
    const fake = fakeChatClient();
    const app = createApp({
      token: TOKEN,
      chat: fake.chat,
      chatTools: chatFixtureTools,
      identity: USER,
    });
    const body = await call(app, TOKEN, "chat_fixture_send", SEND_ARGS);
    expect(body.result.content[0]?.text).toBe(CHAT_NEEDS_PERSON);
    expect(fake.calls).toEqual([]);
  });
});
