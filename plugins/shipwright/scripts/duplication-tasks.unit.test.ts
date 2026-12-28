import { describe, expect, it } from "bun:test";
import {
  buildDuplicationTasks,
  type DuplicationCandidate,
  type ExistingTask,
} from "./duplication-tasks.ts";

const PATTERN = {
  id: "single-retry",
  kind: "enforce",
  description: "Retry with backoff lives in one place",
  canonical_home: "src/lib/retry.ts",
  detector: { type: "single-home", symbol: "retryWithBackoff" },
  paths: ["src/**"],
};

const cand = (o: Partial<DuplicationCandidate> = {}): DuplicationCandidate => ({
  fingerprint: "a1b2c3d4e5f6",
  description: "Retry with backoff",
  files: ["src/a.ts:10 - own retry loop", "src/b.ts:22 - own retry loop"],
  proposedShape: "retryWithBackoff(fn, opts) in src/lib/retry.ts",
  proposedPattern: PATTERN,
  route: "auto",
  coexist: [["src/a.ts:10"], ["src/b.ts:22"]],
  ...o,
});

const REPO = "acme/Widgets";
const WEEK = "2026-W48";
const build = (...c: DuplicationCandidate[]) =>
  buildDuplicationTasks(c, REPO, WEEK);
const base = `duplication-a1b2c3d4-widgets-${WEEK}`;
const chainIds = [
  `${base}-pattern`,
  `${base}-build`,
  `${base}-coexist-1`,
  `${base}-coexist-2`,
  `${base}-eliminate`,
];
const BASELINE = ".shipwright/patterns/baselines/single-retry.json";

describe("chain shape", () => {
  it("emits pattern, build, coexist-N, eliminate in order with deterministic ids", () => {
    expect(build(cand()).map((t) => t.id)).toEqual(chainIds);
    expect(build(cand())).toEqual(build(cand()));
  });

  it("makes each task depend on the previous one only", () => {
    expect(build(cand()).map((t) => t.dependencies)).toEqual([
      [],
      ...chainIds.slice(0, -1).map((id) => [id]),
    ]);
  });

  it("gives every task its own branch derived from its id", () => {
    const tasks = build(cand());
    for (const t of tasks) expect(t.branch).toBe(`fix/${t.id.toLowerCase()}`);
    expect(new Set(tasks.map((t) => t.branch)).size).toBe(tasks.length);
  });

  it("keeps the common fields on every task", () => {
    for (const t of build(cand())) {
      expect(t).toMatchObject({
        source: "duplication-fix",
        originKind: "cron",
        originRef: "duplication-patrol",
        repo: REPO,
        layer: "Shared",
        priority: "low",
      });
      expect(t.title.startsWith("Duplication: Retry with backoff")).toBe(true);
      expect(t.acceptanceCriteria.length).toBeGreaterThan(0);
      expect(t.description).toContain("a1b2c3d4e5f6");
    }
  });

  it("chains each pattern separately", () => {
    const tasks = build(
      cand(),
      cand({ fingerprint: "ffff0000aaaa", coexist: [["src/c.ts:1"]] }),
    );
    const second = tasks.slice(chainIds.length);
    expect(second[0].dependencies).toEqual([]);
    expect(second).toHaveLength(4);
    expect(second.every((t) => t.id.includes("ffff0000"))).toBe(true);
  });
});

describe("pattern task", () => {
  it("adds the proposed pattern file and its baseline without plugin defaults", () => {
    const [t] = build(cand());
    expect(t.description).toContain(".shipwright/patterns/single-retry.yml");
    expect(t.description).toContain(BASELINE);
    expect(t.description).toContain(
      "pattern-check.ts --repo . --init-baseline --no-defaults",
    );
    expect(t.description).toContain('"symbol": "retryWithBackoff"');
    expect(t.acceptanceCriteria.join("\n")).toContain(
      "every non-canonical occurrence",
    );
  });

  it("drops a custom baseline path so the default one is used", () => {
    const [t] = build(
      cand({
        proposedPattern: { ...PATTERN, baseline: "elsewhere/base.json" },
      }),
    );
    expect(t.description).not.toContain("elsewhere/base.json");
  });
});

describe("eliminate requires an empty baseline", () => {
  it("states the empty baseline and clean pattern-check as acceptance criteria", () => {
    const t = build(cand()).at(-1);
    const ac = t?.acceptanceCriteria.join("\n") ?? "";
    expect(ac).toContain(`${BASELINE} has "entries": []`);
    expect(ac).toContain("no new, known or stale");
    expect(t?.description).toContain("--update-baseline");
  });

  it("tells build and coexist steps to shrink the baseline in the same PR", () => {
    for (const t of build(cand()).slice(1, -1))
      expect(t.description).toContain("--update-baseline");
  });

  it("names the call sites each coexist task covers", () => {
    const tasks = build(cand());
    expect(tasks[2].description).toContain("This step migrates: src/a.ts:10");
    expect(tasks[3].description).toContain("This step migrates: src/b.ts:22");
  });
});

describe("routing", () => {
  it("auto: every task is a pending dev task", () => {
    for (const t of build(cand())) {
      expect(t).toMatchObject({ kind: "dev", status: "pending", hitl: false });
      expect(t.blockedReason).toBeUndefined();
      expect(t.description).toContain("Route: auto");
    }
  });

  it("review: only the pattern task is blocked with the question", () => {
    const [first, ...rest] = build(
      cand({ route: "review", question: "Which retry shape wins?" }),
    );
    expect(first.status).toBe("blocked");
    expect(first.blockedReason?.startsWith("needs-review:")).toBe(true);
    expect(first.blockedReason).toContain("Which retry shape wins?");
    expect(first.blockedReason).toContain("cancel every task in the chain");
    expect(rest).toHaveLength(4);
    for (const t of rest) {
      expect(t).toMatchObject({ kind: "dev", status: "pending", hitl: false });
      expect(t.dependencies).toHaveLength(1);
      expect(t.description).toContain("Route: review");
    }
  });

  it.each([
    ["missing", null],
    ["not enforce", { ...PATTERN, kind: "exemplar" }],
    ["namespaced id", { ...PATTERN, id: "shipwright/retry" }],
    ["no detector type", { ...PATTERN, detector: {} }],
    ["no paths", { ...PATTERN, paths: [] }],
  ])("downgrades auto to review with a fallback id: %s proposal", (_n, p) => {
    const tasks = build(cand({ proposedPattern: p }));
    expect(tasks[0].status).toBe("blocked");
    expect(tasks[0].description).toContain(
      ".shipwright/patterns/dup-a1b2c3d4.yml",
    );
    expect(tasks[0].description).toContain("Route: review");
    expect(tasks.at(-1)?.acceptanceCriteria.join("\n")).toContain(
      "baselines/dup-a1b2c3d4.json",
    );
  });

  it("plan: pattern task then one hitl prd task depending on it", () => {
    const tasks = build(cand({ route: "plan", coexist: undefined }));
    expect(tasks.map((t) => t.id)).toEqual([`${base}-pattern`, `${base}-plan`]);
    expect(tasks[0]).toMatchObject({
      kind: "dev",
      status: "pending",
      hitl: false,
    });
    expect(tasks[1]).toMatchObject({
      kind: "prd",
      status: "pending",
      hitl: true,
      dependencies: [`${base}-pattern`],
    });
    expect(tasks[1].description).toContain("Problem statement");
    expect(tasks[1].description).toContain("Strangler-fig");
    expect(tasks[1].description).toContain(`${BASELINE} has "entries": []`);
  });

  it("plan with an open question blocks the pattern task for review", () => {
    const tasks = build(cand({ route: "plan", question: "Which shape?" }));
    expect(tasks[0].status).toBe("blocked");
    expect(tasks[1]).toMatchObject({ kind: "prd", hitl: true });
  });

  it("sets hitl true on the plan task only", () => {
    const hitl = build(
      cand(),
      cand({ fingerprint: "bbbb1111", route: "plan" }),
    ).filter((t) => t.hitl);
    expect(hitl.map((t) => t.kind)).toEqual(["prd"]);
  });
});

describe("input validation", () => {
  it.each([
    ["fingerprint", { fingerprint: "" }],
    ["description", { description: " " }],
    ["files", { files: [] }],
    ["proposedShape", { proposedShape: "" }],
    ["route", { route: "later" as "auto" }],
    ["coexist", { coexist: [] }],
  ])("rejects a candidate with a bad %s", (field, bad) => {
    expect(() => build(cand(bad))).toThrow(field);
  });

  it("rejects unbatched coexist sites on the plan route too", () => {
    const coexist = ["src/a.ts:10"] as unknown as string[][];
    expect(() => build(cand({ route: "plan", coexist }))).toThrow("coexist");
  });

  it("rejects a repo that is not org/repo", () => {
    expect(() => buildDuplicationTasks([cand()], "widgets", WEEK)).toThrow(
      "repo",
    );
  });

  it("returns no tasks for no candidates", () => {
    expect(build()).toEqual([]);
  });
});

// ─── Continuing a chain the open-task cap split ───────────────────────────────

describe("partly filed chain", () => {
  const LATER = "2026-W50";
  const first = build(cand());
  const filedAs = (n: number, status = "done"): ExistingTask[] =>
    first
      .slice(0, n)
      .map((t) => ({ id: t.id, status, description: t.description }));
  const rebuild = (existing: ExistingTask[], c = cand()) =>
    buildDuplicationTasks([c], REPO, LATER, existing);

  it("emits only the unfiled steps, under the chain's first week", () => {
    const tasks = rebuild(filedAs(2));
    expect(tasks.map((t) => t.id)).toEqual(chainIds.slice(2));
    expect(tasks[0].dependencies).toEqual([chainIds[1]]);
    expect(tasks[1].dependencies).toEqual([chainIds[2]]);
  });

  it("follows the recorded plan, not a redrafted one", () => {
    const redrafted = cand({
      coexist: [["src/zzz.ts:1"]],
      proposedPattern: { ...PATTERN, id: "other-name" },
    });
    expect(rebuild(filedAs(2), redrafted)).toEqual(
      first.slice(2) as ReturnType<typeof rebuild>,
    );
  });

  it("uses the drafted candidate when no plan is recorded", () => {
    const bare = filedAs(3).map(({ id, status }) => ({ id, status }));
    expect(rebuild(bare).map((t) => t.id)).toEqual(chainIds.slice(3));
  });

  it("keeps continuing across several instalments", () => {
    const second = rebuild(filedAs(3));
    const filed = [
      ...filedAs(3),
      { ...second[0], status: "pending" },
    ] as ExistingTask[];
    expect(rebuild(filed).map((t) => t.id)).toEqual(chainIds.slice(4));
  });

  it("does not continue a chain whose filed tasks were all cancelled", () => {
    expect(rebuild(filedAs(2, "cancelled")).map((t) => t.id)).toEqual(
      chainIds.map((id) => id.replace(WEEK, LATER)),
    );
  });

  it("queues nothing for a fully filed chain that still has an open task", () => {
    expect(rebuild(filedAs(5, "blocked"))).toEqual([]);
  });

  it("starts a new chain once a fully filed one is finished", () => {
    expect(rebuild(filedAs(5)).map((t) => t.id)).toEqual(
      chainIds.map((id) => id.replace(WEEK, LATER)),
    );
  });

  it("treats a filed plan task as completing a plan chain", () => {
    const planned = cand({ route: "plan" });
    const existing = build(planned).map((t) => ({
      id: t.id,
      status: "pending",
    }));
    expect(rebuild(existing, planned)).toEqual([]);
  });

  it("skips a candidate that an open task under an older id form names", () => {
    const old = {
      id: "duplication-old-form",
      status: "pending",
      description: "Fingerprint: a1b2c3d4e5f6",
    };
    expect(rebuild([old])).toEqual([]);
    expect(rebuild([{ ...old, status: "done" }])).toHaveLength(5);
  });

  it("emits continuations before new chains", () => {
    const other = cand({
      fingerprint: "ffff0000aaaa",
      coexist: [["src/c.ts:1"]],
    });
    const tasks = buildDuplicationTasks(
      [other, cand()],
      REPO,
      LATER,
      filedAs(2),
    );
    expect(tasks.slice(0, 3).map((t) => t.id)).toEqual(chainIds.slice(2));
    expect(tasks[3].id).toBe(`duplication-ffff0000-widgets-${LATER}-pattern`);
  });
});
