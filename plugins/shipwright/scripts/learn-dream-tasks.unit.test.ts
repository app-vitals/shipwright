import { describe, expect, it } from "bun:test";
import { isoWeek } from "./entropy-baseline.ts";
import {
  type ActiveTask,
  buildLearnDreamTasks,
  fetchActiveTasks,
  fetchCoveredRepos,
  type LearnDreamCandidate,
  learningHash,
} from "./learn-dream-tasks.ts";

const cand = (o: Partial<LearnDreamCandidate> = {}): LearnDreamCandidate => ({
  kind: "add",
  repo: "acme/widgets",
  file: "docs/Testing Guide.md",
  change: "Always run  the unit tests\nbefore pushing",
  evidence: ["session-1: user said so"],
  route: "auto",
  needs_review: null,
  local_justification: null,
  ...o,
});
const covered = new Set(["acme/widgets", "acme/other"]);
const WEEK = "2026-W48";
const build = (c: unknown[], active: ActiveTask[] = [], cov = covered) =>
  buildLearnDreamTasks(c as LearnDreamCandidate[], cov, active, WEEK);

describe("id / branch derivation", () => {
  it("derives stable id, branch, title and fixed fields", () => {
    const { tasks } = build([cand()]);
    expect(tasks).toHaveLength(1);
    const t = tasks[0];
    const h = learningHash(cand());
    expect(h).toMatch(/^[0-9a-f]{6}$/);
    expect(t.id).toBe(`learn-dream-acme-widgets-${h}-${WEEK}`);
    expect(t.branch).toBe(`docs/learn-dream-testing-guide-${h}`);
    expect(t.title.startsWith("docs: ")).toBe(true);
    expect(t).toMatchObject({
      repo: "acme/widgets",
      kind: "dev",
      layer: "Shared",
      source: "learn-dream",
      originKind: "cron",
      originRef: "learn-dream",
      status: "pending",
      hitl: false,
    });
    expect(t.description).toContain("Always run");
    expect(t.description).toContain("session-1: user said so");
    expect(t.description).toContain("add");
  });

  it("uses chore: for non-markdown files", () => {
    const { tasks } = build([cand({ file: ".claude/settings.json" })]);
    expect(tasks[0].title.startsWith("chore: ")).toBe(true);
  });

  it("hash ignores case and whitespace in change but not repo/file", () => {
    const a = learningHash(cand());
    expect(
      learningHash(
        cand({ change: " always RUN the unit tests before   pushing" }),
      ),
    ).toBe(a);
    expect(learningHash(cand({ file: "other.md" }))).not.toBe(a);
    expect(learningHash(cand({ repo: "acme/other" }))).not.toBe(a);
  });

  it("caps and sanitizes the slug", () => {
    const { tasks } = build([cand({ file: `a/${"x".repeat(100)}!!.md` })]);
    const slug = tasks[0].branch
      .replace(/^docs\/learn-dream-/, "")
      .replace(/-[0-9a-f]{6}$/, "");
    expect(slug).toMatch(/^x+$/);
    expect(slug.length).toBeLessThanOrEqual(40);
  });

  it("same candidate same week gives the same id; different week differs only in suffix", () => {
    const a = build([cand()]).tasks[0];
    const b = build([cand()]).tasks[0];
    expect(a.id).toBe(b.id);
    const c = buildLearnDreamTasks([cand()], covered, [], "2026-W49").tasks[0];
    expect(c.id).not.toBe(a.id);
    expect(c.branch).toBe(a.branch);
  });
});

describe("routing", () => {
  it("review => blocked with needs-review reason, not hitl", () => {
    const { tasks } = build([
      cand({ route: "review", needs_review: "Is this team-wide?" }),
    ]);
    expect(tasks[0]).toMatchObject({
      status: "blocked",
      blockedReason: "needs-review: Is this team-wide?",
      hitl: false,
    });
  });
  it("auto has no blockedReason", () => {
    expect(build([cand()]).tasks[0].blockedReason).toBeUndefined();
  });
});

describe("invalid", () => {
  const cases: [string, unknown][] = [
    ["missing repo", cand({ repo: undefined as unknown as string })],
    ["repo not org/repo", cand({ repo: "widgets" })],
    ["repo with extra segment", cand({ repo: "a/b/c" })],
    ["empty file", cand({ file: "" })],
    ["unsluggable file", cand({ file: "docs/!!!.md" })],
    ["invalid route", cand({ route: "plan" as never })],
    [
      "review without needs_review",
      cand({ route: "review", needs_review: null }),
    ],
    [
      "review with blank needs_review",
      cand({ route: "review", needs_review: "  " }),
    ],
    ["invalid kind", cand({ kind: "nuke" as never })],
    ["empty change", cand({ change: " " })],
    ["non-object", null],
  ];
  for (const [name, c] of cases) {
    it(`rejects ${name}`, () => {
      const r = build([c]);
      expect(r.tasks).toEqual([]);
      expect(r.invalid).toHaveLength(1);
      expect(r.invalid[0].reason.length).toBeGreaterThan(0);
    });
  }
});

describe("unroutable", () => {
  it("keeps candidate, evidence and reason; never emits", () => {
    const c = cand({ repo: "evil/elsewhere" });
    const r = build([c]);
    expect(r.tasks).toEqual([]);
    expect(r.unroutable).toHaveLength(1);
    expect(r.unroutable[0].candidate).toEqual(c);
    expect(r.unroutable[0].candidate.evidence).toEqual(c.evidence);
    expect(r.unroutable[0].reason).toContain("scope");
  });
  it("empty covered set makes everything unroutable", () => {
    expect(build([cand()], [], new Set()).unroutable).toHaveLength(1);
  });
});

describe("dedup", () => {
  const id = build([cand()]).tasks[0].id;
  const branch = build([cand()]).tasks[0].branch;
  it("drops on equal id", () => {
    const r = build([cand()], [{ id, repo: "acme/widgets", branch: "x" }]);
    expect(r.tasks).toEqual([]);
    expect(r.deduped).toHaveLength(1);
  });
  it("drops on same repo + hash across weeks (id and branch)", () => {
    const old = `learn-dream-acme-widgets-${learningHash(cand())}-2026-W40`;
    expect(
      build([cand()], [{ id: old, repo: "acme/widgets", branch: null }])
        .deduped,
    ).toHaveLength(1);
    expect(
      build([cand()], [{ id: "zzz", repo: "acme/widgets", branch }]).deduped,
    ).toHaveLength(1);
  });
  it("does not match a different repo with the same hash", () => {
    const r = build([cand()], [{ id: "zzz", repo: "acme/other", branch }]);
    expect(r.tasks).toHaveLength(1);
  });
  it("dedupes identical candidates within a batch", () => {
    const r = build([
      cand(),
      cand({ change: "ALWAYS run the unit tests before pushing" }),
    ]);
    expect(r.tasks).toHaveLength(1);
    expect(r.deduped).toHaveLength(1);
  });
  it("does not dedup invalid/unroutable against active tasks", () => {
    const r = build(
      [cand({ repo: "evil/x" })],
      [{ id, repo: "acme/widgets", branch }],
    );
    expect(r.unroutable).toHaveLength(1);
    expect(r.deduped).toEqual([]);
  });
});

describe("ISO week boundaries", () => {
  it("derives the id week from isoWeek across the year boundary", () => {
    const cases: [string, string][] = [
      ["2026-12-31T12:00:00Z", "2026-W53"],
      ["2027-01-03T23:59:59Z", "2026-W53"],
      ["2027-01-04T00:00:00Z", "2027-W01"],
    ];
    for (const [iso, want] of cases) {
      const w = isoWeek(new Date(iso));
      expect(w).toBe(want);
      expect(buildLearnDreamTasks([cand()], covered, [], w).tasks[0].id).toBe(
        `learn-dream-acme-widgets-${learningHash(cand())}-${want}`,
      );
    }
  });

  it("same candidate within one week yields the same id", () => {
    const a = isoWeek(new Date("2027-01-04T00:00:00Z"));
    const b = isoWeek(new Date("2027-01-10T23:59:59Z"));
    expect(a).toBe(b);
    expect(build([cand()]).tasks[0].id).toBe(build([cand()]).tasks[0].id);
  });
});

describe("fetchCoveredRepos", () => {
  it("sends repeatable repo params with bearer auth and returns covered set", async () => {
    let seen: { url: string; auth: string | null } | undefined;
    const fetchFn = (async (url: string, init?: RequestInit) => {
      seen = { url, auth: new Headers(init?.headers).get("authorization") };
      return Response.json({ covered: ["acme/widgets"], uncovered: ["x/y"] });
    }) as unknown as typeof fetch;
    const set = await fetchCoveredRepos(
      ["acme/widgets", "x/y", "acme/widgets"],
      { baseUrl: "http://ts/", token: "tok", fetchFn },
    );
    expect([...set]).toEqual(["acme/widgets"]);
    expect(seen?.auth).toBe("Bearer tok");
    const u = new URL(seen?.url ?? "");
    expect(u.pathname).toBe("/sessions/preflight/scope");
    expect(u.searchParams.getAll("repo")).toEqual(["acme/widgets", "x/y"]);
  });
  it("skips the call for no repos and throws on HTTP error", async () => {
    const boom = (async () =>
      new Response("no", { status: 500 })) as unknown as typeof fetch;
    expect(
      (
        await fetchCoveredRepos([], {
          baseUrl: "http://ts",
          token: "t",
          fetchFn: boom,
        })
      ).size,
    ).toBe(0);
    await expect(
      fetchCoveredRepos(["a/b"], {
        baseUrl: "http://ts",
        token: "t",
        fetchFn: boom,
      }),
    ).rejects.toThrow();
  });
});

describe("fetchActiveTasks", () => {
  it("covers all three statuses and follows nextCursor", async () => {
    const calls: URL[] = [];
    const fetchFn = (async (url: string) => {
      const u = new URL(url);
      calls.push(u);
      const status = u.searchParams.get("status");
      const cursor = u.searchParams.get("cursor");
      if (status === "pending" && !cursor)
        return Response.json({
          tasks: [{ id: "p1", repo: "a/b", branch: "b1" }],
          nextCursor: "c2",
        });
      if (status === "pending" && cursor === "c2")
        return Response.json({
          tasks: [{ id: "p2", repo: "a/b", branch: null }],
          nextCursor: null,
        });
      if (status === "in_progress")
        return Response.json({
          tasks: [{ id: "i1", repo: "a/b", branch: "b3" }],
          nextCursor: null,
        });
      return Response.json({
        tasks: [{ id: "k1", repo: null }],
        nextCursor: null,
      });
    }) as unknown as typeof fetch;
    const tasks = await fetchActiveTasks({
      baseUrl: "http://ts",
      token: "t",
      fetchFn,
    });
    expect(tasks.map((t) => t.id).sort()).toEqual(["i1", "k1", "p1", "p2"]);
    expect(new Set(calls.map((u) => u.searchParams.get("status")))).toEqual(
      new Set(["pending", "in_progress", "blocked"]),
    );
    expect(calls.every((u) => u.searchParams.get("limit") === "1000")).toBe(
      true,
    );
    expect(
      calls.filter((u) => u.searchParams.get("cursor") === "c2"),
    ).toHaveLength(1);
  });
});
