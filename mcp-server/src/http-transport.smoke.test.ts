/**
 * Smoke coverage for the stateless MCP Streamable HTTP transport: in-process
 * `app.request()` against a fake upstream, no sockets.
 */

import { describe, expect, it } from "bun:test";
import { z } from "zod";
import pkg from "../package.json" with { type: "json" };
import { createApp } from "./index.ts";
import { deriveSigningKey, signAccessToken } from "./oauth/index.ts";
import { fakeContext, rpc } from "./testing.ts";
import { echoTool } from "./tools/fixture-tool.ts";
import { defineTool } from "./tools/tool-module.ts";

const TOKEN = "inbound-token";
const auth = { authorization: `Bearer ${TOKEN}` };

const upstreamCalls: Array<{ url: string; method: string }> = [];
const fakeUpstream = (async (input: RequestInfo | URL, init?: RequestInit) => {
  upstreamCalls.push({ url: String(input), method: init?.method ?? "GET" });
  return new Response(JSON.stringify({ id: "t1", title: "Task A" }), {
    status: 200,
  });
}) as typeof fetch;

const buildApp = () =>
  createApp({
    token: TOKEN,
    tools: [echoTool],
    context: fakeContext(fakeUpstream),
  });

describe("stateless /mcp", () => {
  it("answers initialize with the shipwright name, package version and no session id", async () => {
    const res = await rpc(
      buildApp(),
      1,
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "0" },
      },
      auth,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("mcp-session-id")).toBeNull();
    const body = (await res.json()) as { result: { serverInfo: unknown } };
    expect(body.result.serverInfo).toMatchObject({
      name: "shipwright",
      version: pkg.version,
    });
  });

  it("tools/list returns the registry's tools, each readOnlyHint true", async () => {
    const res = await rpc(buildApp(), 2, "tools/list", {}, auth);
    const body = (await res.json()) as {
      result: {
        tools: Array<{
          name: string;
          annotations?: { readOnlyHint?: boolean };
          inputSchema: { type: string };
        }>;
      };
    };
    expect(body.result.tools.map((t) => t.name)).toEqual(["fixture_echo"]);
    for (const t of body.result.tools) {
      expect(t.annotations?.readOnlyHint).toBe(true);
      expect(t.inputSchema.type).toBe("object");
    }
  });

  it("tools/call runs the handler against the fake upstream with GET only", async () => {
    upstreamCalls.length = 0;
    const res = await rpc(
      buildApp(),
      3,
      "tools/call",
      { name: "fixture_echo", arguments: { id: "t9" } },
      auth,
    );
    const body = (await res.json()) as {
      result: { content: Array<{ text: string }>; isError?: boolean };
    };
    expect(body.result.isError).toBeUndefined();
    expect(JSON.parse(body.result.content[0].text).task.title).toBe("Task A");
    expect(upstreamCalls).toEqual([
      { url: "http://task-store.test/tasks/t9", method: "GET" },
    ]);
  });

  it("tools/call rejects invalid input and unknown tools as tool errors", async () => {
    const bad = await rpc(
      buildApp(),
      4,
      "tools/call",
      { name: "fixture_echo", arguments: { id: 5 } },
      auth,
    );
    const badBody = (await bad.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    expect(badBody.result.isError).toBe(true);
    expect(badBody.result.content[0].text).toContain("Invalid input");
    const unknown = await rpc(
      buildApp(),
      5,
      "tools/call",
      { name: "nope", arguments: {} },
      auth,
    );
    expect(
      ((await unknown.json()) as { result: { isError: boolean } }).result
        .isError,
    ).toBe(true);
  });

  it("serves initialize, tools/list and tools/call sequentially from one app instance", async () => {
    const app = buildApp();
    const requests: Array<[number, string, Record<string, unknown>]> = [
      [
        6,
        "initialize",
        {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "t", version: "0" },
        },
      ],
      [7, "tools/list", {}],
      [8, "tools/call", { name: "fixture_echo", arguments: { id: "t9" } }],
    ];
    for (const [id, method, params] of requests) {
      const res = await rpc(app, id, method, params, auth);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        id: number;
        result?: unknown;
        error?: unknown;
      };
      expect(body.error).toBeUndefined();
      expect(body.id).toBe(id);
      expect(body.result).toBeDefined();
    }
  });

  it("answers 405 to GET and DELETE and 401 without the inbound token", async () => {
    const app = buildApp();
    expect(
      (await app.request("/mcp", { method: "GET", headers: auth })).status,
    ).toBe(405);
    expect(
      (await app.request("/mcp", { method: "DELETE", headers: auth })).status,
    ).toBe(405);
    expect((await rpc(app, 9, "tools/list", {})).status).toBe(401);
  });
});

describe("caller identity reaches the tool handler", () => {
  const PUBLIC = "https://mcp.example.com";
  const KEY = deriveSigningKey({
    SHIPWRIGHT_MCP_SERVER_SIGNING_KEY: "k".repeat(40),
  });
  // Echoes the identity the handler sees, and proves the base context's
  // readers are still reachable through the identity layer.
  const identityTool = defineTool({
    name: "fixture_identity",
    description: "Echo the caller identity.",
    inputSchema: z.object({}),
    readOnlyHint: true,
    handler: async (_args, ctx) => ({
      identity: ctx.identity ?? null,
      hasTaskStore: ctx.taskStore !== undefined,
    }),
  });
  const app = createApp({
    token: TOKEN,
    oauth: { publicUrl: PUBLIC, signingKey: KEY },
    tools: [identityTool],
    context: fakeContext(fakeUpstream),
  });
  const callAs = async (bearer: string) => {
    const res = await rpc(
      app,
      10,
      "tools/call",
      { name: "fixture_identity", arguments: {} },
      { authorization: `Bearer ${bearer}` },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { content: Array<{ text: string }>; isError?: boolean };
    };
    expect(body.result.isError).toBeUndefined();
    return JSON.parse(body.result.content[0].text);
  };

  it("service token: handler receives the service identity", async () => {
    expect(await callAs(TOKEN)).toEqual({
      identity: { kind: "service" },
      hasTaskStore: true,
    });
  });

  for (const admin of [true, false]) {
    it(`signed access token (admin ${admin}): handler receives the user's id, email and admin flag`, async () => {
      const token = signAccessToken(KEY, {
        sub: "user-1",
        email: "a@example.com",
        admin,
        aud: `${PUBLIC}/mcp`,
      });
      expect(await callAs(token)).toEqual({
        identity: {
          kind: "user",
          userId: "user-1",
          email: "a@example.com",
          admin,
          chat: false,
        },
        hasTaskStore: true,
      });
    });
  }
});
