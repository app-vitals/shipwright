import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../mcp-server.ts";
import { fakeContext } from "../testing.ts";
import { prsListTool } from "./prs-list.ts";

type Pr = Record<string, unknown>;

function pr(n: number, over: Pr = {}): Pr {
  return {
    id: `pr${n}`,
    accountId: "a1",
    repo: "org/x",
    prNumber: n,
    title: `PR ${n}`,
    state: "merged",
    reviewState: "approved",
    blocked: false,
    origin: "shipwright",
    taskId: null,
    verdictOutcome: "perfect",
    verdictMissedParts: [],
    ...over,
  };
}

const WITH_EVIDENCE = { patchPluginVersion: "1.2.3", patchStampModel: "m1" };

async function setup(
  prs: Pr[],
  opts: { pageSize?: number; sessionTaskIds?: string[] } = {},
) {
  const requests: URL[] = [];
  const fetchImpl = (async (url: string) => {
    const u = new URL(url);
    requests.push(u);
    if (u.pathname === "/metrics/accounts") {
      return new Response(
        JSON.stringify({ accounts: [{ id: "a1", name: "Acme" }] }),
      );
    }
    // Emulates GET /prs: fixtures are in ascending createdAt order (the
    // upstream default); filters repo, verdict, session (via the linked task
    // id), blocked=true|false (row flag OR a blocked linked task, modelled by
    // `linkedTaskBlocked`), honours sort=desc and fields= (named columns
    // missing from a fixture come back null, as Prisma returns them), pages
    // by index, and reports `total` of the filtered set.
    const repos = u.searchParams.getAll("repo");
    let rows = prs.filter(
      (p) => !repos.length || repos.includes(p.repo as string),
    );
    const verdict = u.searchParams.get("verdict");
    if (verdict) rows = rows.filter((p) => p.verdictOutcome === verdict);
    if (u.searchParams.get("session")) {
      rows = rows.filter((p) =>
        (opts.sessionTaskIds ?? []).includes(p.taskId as string),
      );
    }
    const isBlocked = (p: Pr) => p.blocked === true || !!p.linkedTaskBlocked;
    const blockedQ = u.searchParams.get("blocked");
    if (blockedQ === "true") rows = rows.filter(isBlocked);
    if (blockedQ === "false") rows = rows.filter((p) => !isBlocked(p));
    if (u.searchParams.get("sort") === "desc") rows = [...rows].reverse();
    const fields = u.searchParams.get("fields");
    if (fields) {
      const names = ["id", ...fields.split(",")];
      rows = rows.map((p) =>
        Object.fromEntries(names.map((f) => [f, p[f] ?? null])),
      );
    }
    const total = rows.length;
    const size = Math.min(
      opts.pageSize ?? Infinity,
      Number(u.searchParams.get("limit") ?? 100),
    );
    const start = Number(u.searchParams.get("cursor") ?? 0);
    rows = rows.slice(start, start + size);
    const next = start + size < total ? String(start + size) : null;
    return new Response(JSON.stringify({ prs: rows, total, nextCursor: next }));
  }) as unknown as typeof fetch;
  const server = createMcpServer({
    tools: [prsListTool],
    context: fakeContext(fetchImpl),
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (args: Record<string, unknown>) => {
    const r = (await client.callTool({
      name: "prs_list",
      arguments: args,
    })) as { isError?: boolean; content: { text: string }[] };
    const text = r.content[0].text;
    return {
      isError: !!r.isError,
      text,
      env: r.isError ? null : JSON.parse(text),
    };
  };
  return { call, requests };
}

describe("prs_list", () => {
  it("forwards verdict upstream and reports the filtered total", async () => {
    const prs = [
      pr(1, { verdictOutcome: "missed", verdictMissedParts: ["ci"] }),
      pr(2),
      pr(3, { repo: "org/y", verdictOutcome: "missed" }),
      pr(4, { verdictOutcome: "missed", verdictMissedParts: ["review"] }),
    ];
    const { call, requests } = await setup(prs);
    const { env } = await call({ repo: ["org/x"], verdict: "missed" });
    expect(env.data.map((r: Pr) => r.prNumber)).toEqual([4, 1]);
    expect(env.data[1].verdictMissedParts).toEqual(["ci"]);
    expect(env.filters.verdict).toBe("missed");
    expect(env.total).toBe(2);
    expect(env.notes.join(" ")).not.toContain("unknown");
    const sent = requests.find((u) => u.pathname === "/prs");
    expect(sent?.searchParams.getAll("repo")).toEqual(["org/x"]);
    expect(sent?.searchParams.get("verdict")).toBe("missed");
  });

  it("asks upstream for newest first, projected to the row fields", async () => {
    const { call, requests } = await setup([pr(1), pr(2), pr(3)]);
    const { env } = await call({});
    expect(env.data.map((r: Pr) => r.prNumber)).toEqual([3, 2, 1]);
    const sent = requests.find((u) => u.pathname === "/prs");
    expect(sent?.searchParams.get("sort")).toBe("desc");
    const fields = sent?.searchParams.get("fields")?.split(",") ?? [];
    expect(fields).toContain("verdictOutcome");
    expect(fields).toContain("patchPluginVersion");
    expect(fields).toContain("patchStampModel");
    expect(fields).not.toContain("findings");
    expect(fields).not.toContain("events");
  });

  it("pages with the upstream cursor and a single upstream request per call", async () => {
    const prs = Array.from({ length: 5 }, (_, i) => pr(i + 1));
    const { call, requests } = await setup(prs, { pageSize: 2 });
    const first = (await call({ limit: 2 })).env;
    expect(first.data.map((r: Pr) => r.prNumber)).toEqual([5, 4]);
    expect(first.total).toBe(5);
    expect(first.nextCursor).toBe("2");
    expect(requests.filter((u) => u.pathname === "/prs")).toHaveLength(1);
    const second = (await call({ limit: 2, cursor: first.nextCursor })).env;
    expect(second.data.map((r: Pr) => r.prNumber)).toEqual([3, 2]);
    const third = (await call({ limit: 2, cursor: second.nextCursor })).env;
    expect(third.data.map((r: Pr) => r.prNumber)).toEqual([1]);
    expect(third.nextCursor).toBeNull();
    const sent = requests.filter((u) => u.pathname === "/prs").at(1);
    expect(sent?.searchParams.get("cursor")).toBe("2");
  });

  it("returns present one-shot-evidence fields with no note", async () => {
    const { call } = await setup([pr(1, WITH_EVIDENCE)]);
    const { env } = await call({});
    expect(env.data[0].patchPluginVersion).toBe("1.2.3");
    expect(env.data[0].patchStampModel).toBe("m1");
    expect(env.notes.join(" ")).not.toContain("patchStampModel");
  });

  it("omits absent one-shot-evidence fields and says so", async () => {
    const { call } = await setup([pr(1)]);
    const { env } = await call({});
    expect("patchPluginVersion" in env.data[0]).toBe(false);
    expect("patchStampModel" in env.data[0]).toBe(false);
    const note = env.notes.find((n: string) => n.includes("patchStampModel"));
    expect(note).toContain("patchPluginVersion");
    expect(note).toContain("omitted");
  });

  it("forwards session upstream with no task lookup and reports the total", async () => {
    const prs = [pr(1, { taskId: "s-1.1" }), pr(2, { taskId: "other" })];
    const { call, requests } = await setup(prs, { sessionTaskIds: ["s-1.1"] });
    const { env } = await call({ session: "s" });
    expect(env.data.map((r: Pr) => r.prNumber)).toEqual([1]);
    expect(env.total).toBe(1);
    expect(env.notes.join(" ")).not.toContain("falling back");
    expect(requests.some((u) => u.pathname === "/tasks")).toBe(false);
    const sent = requests.find((u) => u.pathname === "/prs");
    expect(sent?.searchParams.get("session")).toBe("s");
  });

  it("applies the result cap with the truncated note and a resumable cursor", async () => {
    const big = "x".repeat(20_000);
    const prs = Array.from({ length: 10 }, (_, i) => pr(i + 1, { title: big }));
    const { call } = await setup(prs);
    const { env } = await call({ limit: 10 });
    expect(env.truncated).toBe(true);
    expect(env.returned).toBeLessThan(10);
    expect(env.nextCursor).not.toBeNull();
    const next = (await call({ limit: 10, cursor: env.nextCursor })).env;
    expect(next.data[0].prNumber).toBe(10 - env.returned);
  });

  it("forwards blocked=false upstream and blocked=true alongside the other filters", async () => {
    const prs = [pr(1, { blocked: true }), pr(2)];
    const { call, requests } = await setup(prs);
    const f = (await call({ blocked: false })).env;
    expect(f.data.map((r: Pr) => r.prNumber)).toEqual([2]);
    expect(f.total).toBe(1);
    const listed = requests.filter((r) => r.pathname === "/prs");
    expect(listed).toHaveLength(1);
    expect(listed[0].searchParams.get("blocked")).toBe("false");
    await call({
      blocked: true,
      state: "open",
      reviewState: "pending",
      origin: ["human", "ci"],
      updatedSince: "2026-01-01T00:00:00Z",
      account: "acme",
    });
    const u = requests.filter((r) => r.pathname === "/prs").at(-1);
    expect(u?.searchParams.get("blocked")).toBe("true");
    expect(u?.searchParams.get("state")).toBe("open");
    expect(u?.searchParams.get("reviewState")).toBe("pending");
    expect(u?.searchParams.get("origin")).toBe("human,ci");
    expect(u?.searchParams.get("accountId")).toBe("a1");
    expect(u?.searchParams.get("updatedSince")).toBe("2026-01-01T00:00:00Z");
  });

  it("blocked=false excludes PRs blocked only by their linked task, like upstream blocked=true", async () => {
    const prs = [pr(1, { linkedTaskBlocked: true }), pr(2), pr(3)];
    const { call } = await setup(prs);
    const notBlocked = (await call({ blocked: false })).env;
    expect(notBlocked.data.map((r: Pr) => r.prNumber)).toEqual([3, 2]);
    expect(notBlocked.total).toBe(2);
    const isBlocked = (await call({ blocked: true })).env;
    expect(isBlocked.data.map((r: Pr) => r.prNumber)).toEqual([1]);
  });
});
