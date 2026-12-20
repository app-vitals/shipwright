import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../mcp-server.ts";
import { fakeContext } from "../testing.ts";
import { reviewFindingsTool } from "./review-findings-tool.ts";

const NR = "not recorded";

function finding(over: Record<string, unknown>) {
  return {
    id: "f",
    title: "t",
    file: "a.ts",
    line: 1,
    repo: "o/r",
    prRecordId: "pr1",
    reviewers: ["shipwright:code-reviewer"],
    severity: null,
    category: null,
    verification: "verified",
    posted: true,
    outcome: "fixed",
    createdAt: "2026-12-30T00:00:00.000Z",
    ...over,
  };
}

async function setup(fixture: {
  summary: unknown;
  allTime: unknown;
  pages?: { findings: unknown[]; nextCursor: string | null }[];
}) {
  const urls: string[] = [];
  let page = 0;
  const fetchImpl = (async (url: string) => {
    urls.push(url);
    const u = new URL(url);
    const json = (b: unknown) => new Response(JSON.stringify(b));
    if (u.pathname === "/review-findings/summary") {
      return json(
        u.searchParams.has("from") ? fixture.summary : fixture.allTime,
      );
    }
    if (u.pathname === "/metrics/accounts") {
      return json({ accounts: [{ id: "a1", name: "Acme" }] });
    }
    if (u.pathname === "/review-findings") {
      return json(
        fixture.pages?.[page++] ?? { findings: [], nextCursor: null },
      );
    }
    return json({});
  }) as unknown as typeof fetch;
  const ctx = fakeContext(fetchImpl);
  ctx.now = () => new Date("2026-12-31T20:00:00Z");
  const server = createMcpServer({ tools: [reviewFindingsTool], context: ctx });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return {
    urls,
    call: async (args: Record<string, unknown>) => {
      const r = (await client.callTool({
        name: "review_findings",
        arguments: args,
      })) as { isError?: boolean; content: { text: string }[] };
      return { isError: !!r.isError, text: r.content[0].text };
    },
  };
}

describe("review_findings", () => {
  it("names the first severity date when older rows are in range", async () => {
    const { call, urls } = await setup({
      summary: {
        groupBy: ["severity"],
        bucket: null,
        groups: [
          { key: { severity: NR }, count: 4 },
          { key: { severity: "important" }, count: 2 },
        ],
        total: 6,
      },
      allTime: {
        groups: [
          { key: { severity: NR }, bucket: "2026-12-10", count: 4 },
          { key: { severity: "important" }, bucket: "2026-12-20", count: 2 },
        ],
      },
    });
    const r = await call({ from: "2026-12-01", to: "2026-12-30" });
    const body = JSON.parse(r.text);
    expect(r.isError).toBe(false);
    expect(body.data.summary.groups).toHaveLength(2);
    expect(body.total).toBe(6);
    expect(body.notes.join(" ")).toContain("2026-12-20");
    const q = new URL(urls[0]).searchParams;
    expect(q.get("groupBy")).toBe("severity");
    expect(q.get("from")).toBe("2026-12-01T08:00:00.000Z");
    expect(q.get("to")).toBe("2026-12-31T08:00:00.000Z");
  });

  it("returns only `not recorded` and says so when severity was never recorded", async () => {
    const { call } = await setup({
      summary: { groups: [{ key: { severity: NR }, count: 3 }], total: 3 },
      allTime: {
        groups: [{ key: { severity: NR }, bucket: "2026-12-29", count: 3 }],
      },
    });
    const body = JSON.parse((await call({ period: "7d" })).text);
    expect(body.data.summary.groups).toEqual([
      { key: { severity: NR }, count: 3 },
    ]);
    expect(body.notes.join(" ")).toContain("not been recorded");
  });

  it("adds no note when every row in range has severity", async () => {
    const { call } = await setup({
      summary: {
        groups: [{ key: { severity: "critical" }, count: 1 }],
        total: 1,
      },
      allTime: {
        groups: [
          { key: { severity: "critical" }, bucket: "2026-12-29", count: 1 },
        ],
      },
    });
    const body = JSON.parse((await call({ period: "7d" })).text);
    expect(body.notes).toEqual([]);
  });

  it("lists the findings behind one group, paged", async () => {
    const { call } = await setup({
      summary: {
        groups: [{ key: { severity: "important" }, count: 1 }],
        total: 1,
      },
      allTime: { groups: [] },
      pages: [
        { findings: [finding({ severity: null })], nextCursor: "c1" },
        {
          findings: [
            finding({
              title: "Bad compare",
              severity: "important",
              category: "security",
            }),
          ],
          nextCursor: "c2",
        },
      ],
    });
    const body = JSON.parse(
      (await call({ period: "7d", listGroup: "important", limit: 10 })).text,
    );
    expect(body.data.findings).toHaveLength(1);
    expect(body.data.findings[0]).toMatchObject({
      title: "Bad compare",
      file: "a.ts",
      pr: "pr1",
      severity: "important",
      category: "security",
      outcome: "fixed",
    });
    expect(body.nextCursor).toBe("c2");
  });

  it("lists absent-field findings under `not recorded`", async () => {
    const { call } = await setup({
      summary: { groups: [], total: 0 },
      allTime: { groups: [] },
      pages: [{ findings: [finding({})], nextCursor: null }],
    });
    const body = JSON.parse((await call({ period: "7d", listGroup: NR })).text);
    expect(body.data.findings[0].severity).toBe(NR);
    expect(body.data.findings[0].category).toBe(NR);
  });

  it("isolates each clause of the in-range `not recorded` check", async () => {
    const cases = [
      // older row before `from`
      { nr: "2026-12-10", from: "2026-12-21", to: "2026-12-30" },
      // older row after `to`
      { nr: "2026-12-16", from: "2026-12-01", to: "2026-12-15" },
      // `not recorded` row in range but after severity was first recorded
      { nr: "2026-12-25", from: "2026-12-21", to: "2026-12-30" },
    ];
    for (const c of cases) {
      const { call } = await setup({
        summary: { groups: [], total: 0 },
        allTime: {
          groups: [
            { key: { severity: NR }, bucket: c.nr, count: 4 },
            { key: { severity: "important" }, bucket: "2026-12-20", count: 2 },
          ],
        },
      });
      const body = JSON.parse((await call({ from: c.from, to: c.to })).text);
      expect({ ...c, notes: body.notes }).toEqual({ ...c, notes: [] });
    }
  });

  it("forwards the caller's cursor, then the page's nextCursor", async () => {
    const { call, urls } = await setup({
      summary: { groups: [], total: 0 },
      allTime: { groups: [] },
      pages: [
        { findings: [finding({ severity: null })], nextCursor: "c1" },
        { findings: [finding({ severity: "important" })], nextCursor: null },
      ],
    });
    const body = JSON.parse(
      (await call({ period: "7d", listGroup: "important", cursor: "c0" })).text,
    );
    expect(body.data.findings).toHaveLength(1);
    const lists = urls
      .map((x) => new URL(x))
      .filter((u) => u.pathname === "/review-findings");
    expect(lists).toHaveLength(2);
    expect(lists[0].searchParams.get("cursor")).toBe("c0");
    expect(lists[1].searchParams.get("cursor")).toBe("c1");
    expect(body.nextCursor).toBeNull();
  });

  it("passes repo, account and bucket upstream", async () => {
    const { call, urls } = await setup({
      summary: { groups: [], total: 0 },
      allTime: { groups: [] },
      pages: [{ findings: [finding({})], nextCursor: null }],
    });
    const r = await call({
      period: "7d",
      repo: ["o/r"],
      account: "acme",
      bucket: "week",
      listGroup: NR,
    });
    expect(r.isError).toBe(false);
    const parsed = urls.map((x) => new URL(x));
    const summary = parsed.find(
      (u) =>
        u.pathname === "/review-findings/summary" && u.searchParams.has("from"),
    );
    const list = parsed.find((u) => u.pathname === "/review-findings");
    expect(summary?.searchParams.get("repo")).toBe("o/r");
    expect(summary?.searchParams.get("accountId")).toBe("a1");
    expect(summary?.searchParams.get("bucket")).toBe("week");
    expect(list?.searchParams.get("repo")).toBe("o/r");
    expect(list?.searchParams.get("accountId")).toBe("a1");
  });

  it("limits the findings list to the period and page size", async () => {
    const { call, urls } = await setup({
      summary: { groups: [], total: 0 },
      allTime: { groups: [] },
      pages: [
        { findings: [finding({ severity: "important" })], nextCursor: null },
      ],
    });
    const r = await call({
      from: "2026-12-01",
      to: "2026-12-30",
      listGroup: "important",
      limit: 10,
    });
    expect(r.isError).toBe(false);
    const list = urls
      .map((x) => new URL(x))
      .find((u) => u.pathname === "/review-findings");
    expect(list?.searchParams.get("from")).toBe("2026-12-01T08:00:00.000Z");
    expect(list?.searchParams.get("to")).toBe("2026-12-31T08:00:00.000Z");
    expect(list?.searchParams.get("limit")).toBe("10");
  });

  it("lists by verification group", async () => {
    const rows = [
      finding({ title: "posted", posted: true, verification: "verified" }),
      finding({ title: "dropped", posted: false, verification: "dropped" }),
      finding({ title: "kept", posted: false, verification: "verified" }),
    ];
    for (const [group, title] of [
      ["posted", "posted"],
      ["dropped", "dropped"],
      ["verified, not posted", "kept"],
    ]) {
      const { call } = await setup({
        summary: { groups: [], total: 0 },
        allTime: { groups: [] },
        pages: [{ findings: rows, nextCursor: null }],
      });
      const body = JSON.parse(
        (
          await call({
            period: "7d",
            groupBy: "verification",
            listGroup: group,
          })
        ).text,
      );
      expect(body.data.findings.map((f: { title: string }) => f.title)).toEqual(
        [title],
      );
    }
  });

  it("lists findings with no reviewers under reviewer `not recorded`", async () => {
    const { call } = await setup({
      summary: { groups: [], total: 0 },
      allTime: { groups: [] },
      pages: [
        {
          findings: [
            finding({ title: "named" }),
            finding({ title: "anon", reviewers: [] }),
          ],
          nextCursor: null,
        },
      ],
    });
    const body = JSON.parse(
      (await call({ period: "7d", groupBy: "reviewer", listGroup: NR })).text,
    );
    expect(body.data.findings.map((f: { title: string }) => f.title)).toEqual([
      "anon",
    ]);
  });

  it("lists by category group", async () => {
    const rows = [
      finding({ title: "sec", severity: "important", category: "security" }),
      finding({ title: "bug", severity: "important", category: "bug" }),
      finding({ title: "none", severity: "important", category: null }),
    ];
    for (const [group, title] of [
      ["security", "sec"],
      [NR, "none"],
    ]) {
      const { call } = await setup({
        summary: { groups: [], total: 0 },
        allTime: { groups: [] },
        pages: [{ findings: rows, nextCursor: null }],
      });
      const body = JSON.parse(
        (await call({ period: "7d", groupBy: "category", listGroup: group }))
          .text,
      );
      expect(body.data.findings.map((f: { title: string }) => f.title)).toEqual(
        [title],
      );
    }
  });

  it("lists by repo group", async () => {
    const { call } = await setup({
      summary: { groups: [], total: 0 },
      allTime: { groups: [] },
      pages: [
        {
          findings: [
            finding({ title: "in a", repo: "o/a", severity: "important" }),
            finding({ title: "in b", repo: "o/b", severity: "important" }),
          ],
          nextCursor: null,
        },
      ],
    });
    const body = JSON.parse(
      (await call({ period: "7d", groupBy: "repo", listGroup: "o/b" })).text,
    );
    expect(body.data.findings.map((f: { title: string }) => f.title)).toEqual([
      "in b",
    ]);
  });

  it("passes a non-default groupBy to the summary request", async () => {
    const { call, urls } = await setup({
      summary: { groups: [], total: 0 },
      allTime: { groups: [] },
    });
    const r = await call({ period: "7d", groupBy: "category" });
    expect(r.isError).toBe(false);
    const summary = urls
      .map((x) => new URL(x))
      .find(
        (u) =>
          u.pathname === "/review-findings/summary" &&
          u.searchParams.has("from"),
      );
    expect(summary?.searchParams.get("groupBy")).toBe("category");
  });

  it("stops after five pages without a match and returns the cursor", async () => {
    const pages = ["c1", "c2", "c3", "c4", "c5", "c6"].map((c) => ({
      findings: [finding({ severity: "minor" })],
      nextCursor: c,
    }));
    const { call, urls } = await setup({
      summary: { groups: [], total: 0 },
      allTime: { groups: [] },
      pages,
    });
    const body = JSON.parse(
      (await call({ period: "7d", listGroup: "critical" })).text,
    );
    const lists = urls
      .map((x) => new URL(x))
      .filter((u) => u.pathname === "/review-findings");
    expect(lists).toHaveLength(5);
    expect(body.data.findings).toEqual([]);
    expect(body.nextCursor).toBe("c5");
    expect(body.notes.join(" ")).toContain("pass nextCursor to continue");
  });

  it("rejects multiple repos and a cursor without listGroup", async () => {
    const { call } = await setup({ summary: {}, allTime: {} });
    expect((await call({ repo: ["o/a", "o/b"] })).isError).toBe(true);
    expect((await call({ cursor: "c" })).isError).toBe(true);
  });
});
