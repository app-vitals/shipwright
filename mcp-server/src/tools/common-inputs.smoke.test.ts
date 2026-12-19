import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { buildEnvelope } from "../envelope.ts";
import { createMcpServer } from "../mcp-server.ts";
import { fakeContext } from "../testing.ts";
import {
  accountInput,
  buildFilters,
  limitInput,
  periodInput,
  periodQuery,
  rejectUnsupported,
  resolveAccount,
  resolvePeriod,
} from "./common-inputs.ts";
import { defineTool } from "./registry.ts";

const tool = defineTool({
  name: "fixture_common",
  description: "Test fixture using the common inputs.",
  inputSchema: z.object({
    ...accountInput,
    ...periodInput,
    ...limitInput,
    owner: z.string().optional(),
  }),
  readOnlyHint: true,
  handler: async (args, ctx) => {
    rejectUnsupported("fixture_common", args, ["account", "period", "limit"]);
    const account = await resolveAccount(ctx, args.account);
    const period = resolvePeriod(args, ctx.now());
    const data = await ctx.metrics.get("/metrics/summary", {
      accountId: account?.id,
      ...periodQuery(period),
    });
    return buildEnvelope({
      data,
      asOf: ctx.now().toISOString(),
      filters: buildFilters({ account, period, limit: args.limit }),
    });
  },
});

async function setup() {
  const requests: string[] = [];
  const fetchImpl = (async (url: string) => {
    requests.push(url);
    const body = url.includes("/metrics/accounts")
      ? { accounts: [{ id: "a1", name: "Acme" }] }
      : { ok: true };
    return new Response(JSON.stringify(body));
  }) as unknown as typeof fetch;
  const server = createMcpServer({
    tools: [tool],
    context: fakeContext(fetchImpl),
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (args: Record<string, unknown>) => {
    const r = (await client.callTool({
      name: "fixture_common",
      arguments: args,
    })) as { isError?: boolean; content: { text: string }[] };
    return { isError: !!r.isError, text: r.content[0].text };
  };
  return { call, requests };
}

describe("common inputs through a fake metrics upstream", () => {
  it("unknown account errors with valid names and makes no data request", async () => {
    const { call, requests } = await setup();
    const r = await call({ account: "nope" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('"Acme"');
    expect(requests.some((u) => u.includes("/metrics/summary"))).toBe(false);
  });

  it("echoes resolved account and period dates in filters", async () => {
    const { call, requests } = await setup();
    const r = await call({ account: "acme", period: "7d" });
    expect(r.isError).toBe(false);
    const env = JSON.parse(r.text);
    expect(env.filters).toMatchObject({
      account: { id: "a1", name: "Acme" },
      period: "7d",
      from: "2025-12-25",
      to: "2025-12-31",
      limit: 25,
    });
    const data = requests.find((u) => u.includes("/metrics/summary")) ?? "";
    expect(data).toContain("accountId=a1");
    expect(data).toContain("preset=7d");
    expect(data).not.toContain("from=");
  });

  it("sends the default window as preset=today, never from == to", async () => {
    const { call, requests } = await setup();
    const r = await call({});
    expect(r.isError).toBe(false);
    const data = requests.find((u) => u.includes("/metrics/summary")) ?? "";
    expect(data).toContain("preset=today");
    expect(data).not.toContain("from=");
    expect(data).not.toContain("to=");
  });

  it("sends from/to only for a custom range", async () => {
    const { call, requests } = await setup();
    const r = await call({ from: "2025-12-01", to: "2025-12-05" });
    expect(r.isError).toBe(false);
    const data = requests.find((u) => u.includes("/metrics/summary")) ?? "";
    expect(data).toContain("from=2025-12-01");
    expect(data).toContain("to=2025-12-05");
    expect(data).not.toContain("preset=");
  });

  it("errors on a filter the tool cannot honour", async () => {
    const { call, requests } = await setup();
    const r = await call({ owner: "me" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("does not support the owner");
    expect(requests).toEqual([]);
  });
});
