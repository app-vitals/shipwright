import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import pkg from "../../package.json" with { type: "json" };
import { createMcpServer } from "../mcp-server.ts";
import { fakeContext } from "../testing.ts";
import { accountsListTool, whoamiTool } from "./identity-tools.ts";
import type { ToolContext } from "./tool-module.ts";

const ACCOUNTS = [
  { id: "a1", name: "Acme", extra: "x" },
  { id: "a2", name: "Beta" },
];

// What metrics' GET /metrics/me really returns to an API-key caller without
// ?userId= (metrics/src/api.ts meRoute): no identity, every account.
const ME_FOR_API_KEY = {
  userId: null,
  email: null,
  isPlatformAdmin: false,
  accounts: ACCOUNTS,
};

async function setup(opts: {
  identity?: ToolContext["identity"];
  qualityStatus?: number;
  prs?: unknown;
  prsStatus?: number;
  accountsStatus?: number;
}) {
  const fetchImpl = (async (url: string) => {
    const json = (b: unknown, status = 200) =>
      new Response(JSON.stringify(b), { status });
    if (url.includes("/metrics/me")) return json(ME_FOR_API_KEY);
    if (url.includes("/metrics/accounts"))
      return json({ accounts: ACCOUNTS }, opts.accountsStatus ?? 200);
    if (url.includes("/metrics/quality/"))
      return json({}, opts.qualityStatus ?? 200);
    if (url.includes("/prs"))
      return json(opts.prs ?? { prs: [] }, opts.prsStatus ?? 200);
    return json({});
  }) as unknown as typeof fetch;
  const server = createMcpServer({
    tools: [whoamiTool, accountsListTool],
    context: { ...fakeContext(fetchImpl), identity: opts.identity },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return async (name: string) => {
    const r = (await client.callTool({ name, arguments: {} })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    return { isError: !!r.isError, body: JSON.parse(r.content[0].text) };
  };
}

describe("whoami", () => {
  it("reports identity, accounts, version and optional data (quality on)", async () => {
    // A real task-store PR row always carries verdictOutcome (null until the
    // PR is evaluated).
    const call = await setup({
      prs: { prs: [{ id: "p", verdictOutcome: null, verdictCommits: null }] },
    });
    const r = await call("whoami");
    expect(r.isError).toBe(false);
    const d = r.body.data;
    expect(d.email).toBeNull();
    expect(d.isAdmin).toBeNull();
    expect(
      r.body.notes.some((n: string) =>
        n.includes("not filtered to the calling user"),
      ),
    ).toBe(true);
    expect(d.accounts).toEqual([
      { id: "a1", name: "Acme" },
      { id: "a2", name: "Beta" },
    ]);
    expect(d.serverVersion).toBe(pkg.version);
    expect(d.optionalData.qualityMetrics).toBe(true);
    expect(d.optionalData.oneShotEvidence).toBe(true);
  });

  it("reports the OAuth user's email and isAdmin true with no unknown note", async () => {
    const call = await setup({
      identity: { kind: "user", email: "dev@example.com", admin: true },
    });
    const r = await call("whoami");
    expect(r.body.data.email).toBe("dev@example.com");
    expect(r.body.data.isAdmin).toBe(true);
    expect(r.body.notes.join(" ")).not.toContain("email");
    expect(r.body.notes.join(" ")).not.toContain("not a signed-in user");
  });

  it("reports email null and a service-credential note for the service token", async () => {
    const call = await setup({ identity: { kind: "service" } });
    const r = await call("whoami");
    expect(r.body.data.email).toBeNull();
    expect(r.body.data.isAdmin).toBeNull();
    expect(
      r.body.notes.some((n: string) => n.includes("service credential")),
    ).toBe(true);
  });

  it("treats a context with no identity as the service identity", async () => {
    const call = await setup({});
    const r = await call("whoami");
    expect(r.body.data.email).toBeNull();
    expect(r.body.data.isAdmin).toBeNull();
    expect(
      r.body.notes.some((n: string) => n.includes("not a signed-in user")),
    ).toBe(true);
  });

  for (const admin of [false, undefined]) {
    it(`an account owner or member (admin ${admin}): isAdmin false, nothing read upstream`, async () => {
      const urls: string[] = [];
      const counting = (async (url: string) => {
        urls.push(String(url));
        return new Response("{}");
      }) as unknown as typeof fetch;
      const r = (await whoamiTool.handler(
        {},
        {
          ...fakeContext(counting),
          identity: { kind: "user", email: "m@example.com", admin, chat: true },
        },
      )) as {
        data: Record<string, unknown>;
        notes: string[];
      };
      expect(r.data).toEqual({
        email: "m@example.com",
        isAdmin: false,
        accounts: null,
        serverVersion: pkg.version,
        optionalData: { qualityMetrics: null, oneShotEvidence: null },
      });
      expect(r.notes.join(" ")).toContain("limited to chat");
      expect(urls).toEqual([]);
    });
  }

  it("reports isAdmin from the identity, not a fixed true", async () => {
    const call = await setup({
      identity: { kind: "user", email: "dev@example.com", admin: false },
    });
    expect((await call("whoami")).body.data.isAdmin).toBe(false);
  });

  it("reports quality metrics off on 404 and evidence absent without verdictOutcome", async () => {
    const call = await setup({
      qualityStatus: 404,
      prs: { prs: [{ id: "p", verdict: "pass" }] },
    });
    const d = (await call("whoami")).body.data;
    expect(d.optionalData.qualityMetrics).toBe(false);
    expect(d.optionalData.oneShotEvidence).toBe(false);
  });

  it("does not fail on other upstream errors; reports unknown with a note", async () => {
    const call = await setup({ qualityStatus: 500, prsStatus: 500 });
    const r = await call("whoami");
    expect(r.isError).toBe(false);
    expect(r.body.data.optionalData.qualityMetrics).toBeNull();
    expect(r.body.data.optionalData.oneShotEvidence).toBeNull();
    expect(r.body.notes).toContain(
      "qualityMetrics is unknown: the metrics service could not be queried.",
    );
    expect(r.body.notes).toContain(
      "oneShotEvidence is unknown: the task store could not be queried.",
    );
  });

  it("does not fail when the accounts lookup fails; reports accounts null with a note", async () => {
    const call = await setup({ accountsStatus: 500 });
    const r = await call("whoami");
    expect(r.isError).toBe(false);
    expect(r.body.data.accounts).toBeNull();
    expect(r.body.data.serverVersion).toBe(pkg.version);
    expect(r.body.notes).toContain(
      "accounts is unknown: the metrics service could not be queried.",
    );
  });
});

describe("accounts_list", () => {
  it("returns id and name only for each visible account", async () => {
    const call = await setup({});
    const r = await call("accounts_list");
    expect(r.isError).toBe(false);
    expect(r.body.data).toEqual([
      { id: "a1", name: "Acme" },
      { id: "a2", name: "Beta" },
    ]);
  });
});
