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
  `${base}-build`,
  `${base}-coexist-1`,
  `${base}-coexist-2`,
  `${base}-eliminate`,
];
const BASELINE = ".shipwright/patterns/baselines/single-retry.json";
const PATTERN_FILE = ".shipwright/patterns/single-retry.yml";
const HELPER = "retryWithBackoff in src/lib/retry.ts";
const small = (o: Partial<DuplicationCandidate> = {}) =>
  cand({ size: "small", helper: HELPER, ...o });
const ac = (t?: { acceptanceCriteria: string[] }) =>
  t?.acceptanceCriteria.join("\n") ?? "";
const everything = (t: { description: string; acceptanceCriteria: string[] }) =>
  `${t.description}\n${ac(t)}`;

describe("small candidate: one task", () => {
  const sites = Array.from({ length: 30 }, (_, i) => `src/f${i}.ts:1`);

  it("emits exactly one fix task with its own branch and no dependencies", () => {
    const tasks = build(small());
    expect(tasks.map((t) => t.id)).toEqual([`${base}-fix`]);
    expect(tasks[0]).toMatchObject({
      kind: "dev",
      status: "pending",
      hitl: false,
      dependencies: [],
      branch: `fix/${base.toLowerCase()}-fix`,
    });
  });

  it("names the helper and every call site, never truncated", () => {
    const [t] = build(
      small({ coexist: [sites.slice(0, 25), sites.slice(25)] }),
    );
    const instructions = t.description.split("Duplication patrol finding")[0];
    for (const text of [instructions, ac(t)]) {
      expect(text).toContain(HELPER);
      for (const site of sites) expect(text).toContain(site);
    }
    expect(instructions).toContain("tests");
    expect(instructions.toLowerCase()).toContain("remove the old copies");
  });

  it("describes one PR, not a chain", () => {
    const [t] = build(small());
    expect(t.description).not.toContain("Strangler-fig");
    expect(t.description).toContain("Route: auto");
  });

  it("review: blocks the single task with a single-task rejection wording", () => {
    const [t] = build(small({ route: "review", question: "Which shape?" }));
    expect(t.status).toBe("blocked");
    expect(t.blockedReason?.startsWith("needs-review: Which shape?")).toBe(
      true,
    );
    expect(t.blockedReason).toContain("cancel this task");
    expect(t.blockedReason).not.toContain("chain");
    expect(t.reasonCode).toBe("needs_review");
  });

  it.each([
    ["helper", { helper: undefined }],
    ["helper", { helper: " " }],
    ["coexist", { coexist: [] }],
    ["coexist", { coexist: undefined }],
    ["size", { route: "plan" as const }],
    ["size", { size: "medium" as "small" }],
  ])("rejects a small candidate with a bad %s", (field, bad) => {
    expect(() => build(small(bad))).toThrow(field);
  });
});

describe("large candidate: chain without an add-pattern step", () => {
  it("emits build, coexist-N, eliminate in order with deterministic ids", () => {
    expect(build(cand()).map((t) => t.id)).toEqual(chainIds);
    expect(build(cand({ size: "large" })).map((t) => t.id)).toEqual(chainIds);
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
    for (const t of [...build(cand()), ...build(small())]) {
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

  it("chains each finding separately", () => {
    const tasks = build(
      cand(),
      cand({ fingerprint: "ffff0000aaaa", coexist: [["src/c.ts:1"]] }),
    );
    const second = tasks.slice(chainIds.length);
    expect(second[0].dependencies).toEqual([]);
    expect(second).toHaveLength(3);
    expect(second.every((t) => t.id.includes("ffff0000"))).toBe(true);
  });

  it("names the call sites each coexist task covers", () => {
    const tasks = build(cand());
    expect(tasks[1].description).toContain("This step migrates: src/a.ts:10");
    expect(tasks[2].description).toContain("This step migrates: src/b.ts:22");
  });
});

describe("optional pattern, last", () => {
  it.each([
    ["one task", small()],
    ["chain", cand()],
  ])("%s: only the final PR adds it, with an empty baseline", (_n, c) => {
    const tasks = build(c);
    const last = tasks.at(-1) as (typeof tasks)[number];
    const instructions = last.description.split(
      "Duplication patrol finding",
    )[0];
    expect(instructions).toContain(PATTERN_FILE);
    expect(instructions).toContain(BASELINE);
    expect(instructions).toContain(
      "pattern-check.ts --repo . --init-baseline --no-defaults",
    );
    expect(instructions).toContain('"symbol": "retryWithBackoff"');
    expect(instructions).toContain('"entries": []');
    expect(instructions).toContain("PR body");
    // Either/or: an inexact rule is never forced on the executor.
    expect(ac(last)).toMatch(
      /"entries": \[\].*or .*left out.*PR body says why/s,
    );
    for (const t of tasks.slice(0, -1)) {
      const own = `${t.description.split("Duplication patrol finding")[0]}\n${ac(t)}`;
      expect(own).not.toContain(".shipwright/patterns");
      expect(own).not.toContain("baseline");
    }
  });

  it.each([
    ["one task", small()],
    ["chain", cand()],
    ["plan", cand({ route: "plan" })],
  ])("%s: the detector must flag the old code before it is kept", (_n, c) => {
    const last = build(c).at(-1) as ReturnType<typeof build>[number];
    const [instructions] = last.description.split("Duplication patrol finding");
    const proof = instructions.indexOf("git worktree add --detach");
    expect(proof).toBeGreaterThan(-1);
    expect(proof).toBeLessThan(instructions.indexOf("--init-baseline"));
    expect(instructions).toContain("git merge-base origin/main HEAD");
    expect(instructions).toContain("parent of the first Coexist PR");
    expect(instructions).toContain("must list every call site");
    expect(instructions).toContain("only if step 2 listed every call site");
    expect(ac(last)).toContain("flag every moved call site");
  });

  it("drops a custom baseline path so the default one is used", () => {
    const [t] = build(
      small({
        proposedPattern: { ...PATTERN, baseline: "elsewhere/base.json" },
      }),
    );
    expect(t.description).not.toContain("elsewhere/base.json");
  });

  it.each([
    ["missing", null],
    ["not enforce", { ...PATTERN, kind: "exemplar" }],
    ["namespaced id", { ...PATTERN, id: "shipwright/retry" }],
    ["no detector type", { ...PATTERN, detector: {} }],
    ["no paths", { ...PATTERN, paths: [] }],
  ])(
    "no pattern (%s proposal): stays auto and says nothing about one",
    (_n, p) => {
      for (const c of [
        small({ proposedPattern: p }),
        cand({ proposedPattern: p }),
        cand({ proposedPattern: p, route: "plan" }),
      ])
        for (const t of build(c)) {
          expect(t.status).toBe("pending");
          expect(t.blockedReason).toBeUndefined();
          const own = `${t.description.split("Chain input: ")[0]}\n${ac(t)}`;
          expect(own).not.toContain(".shipwright/patterns");
          expect(own).not.toContain("baseline");
          expect(own).not.toContain("dup-a1b2c3d4");
          expect(own).not.toContain("proposed_pattern");
        }
    },
  );
});

describe("routing", () => {
  it("auto: every task is a pending dev task", () => {
    for (const t of build(cand())) {
      expect(t).toMatchObject({ kind: "dev", status: "pending", hitl: false });
      expect(t.blockedReason).toBeUndefined();
      expect(t.description).toContain("Route: auto");
    }
  });

  it("review: only the first task is blocked with the question", () => {
    const [first, ...rest] = build(
      cand({ route: "review", question: "Which retry shape wins?" }),
    );
    expect(first.id).toBe(`${base}-build`);
    expect(first.status).toBe("blocked");
    expect(first.blockedReason?.startsWith("needs-review:")).toBe(true);
    expect(first.blockedReason).toContain("Which retry shape wins?");
    expect(first.blockedReason).toContain("cancel every task in the chain");
    expect(rest).toHaveLength(3);
    for (const t of rest) {
      expect(t).toMatchObject({ kind: "dev", status: "pending", hitl: false });
      expect(t.dependencies).toHaveLength(1);
      expect(t.description).toContain("Route: review");
    }
  });

  it("an open question alone makes the route review, with a default question otherwise", () => {
    expect(build(small({ question: "Why?" }))[0].status).toBe("blocked");
    const [t] = build(small({ route: "review", proposedPattern: null }));
    expect(t.blockedReason).toContain("canonical shape");
    expect(t.blockedReason).not.toContain("proposed_pattern");
  });

  it("plan: a single hitl prd task", () => {
    const tasks = build(cand({ route: "plan", coexist: undefined }));
    expect(tasks.map((t) => t.id)).toEqual([`${base}-plan`]);
    expect(tasks[0]).toMatchObject({
      kind: "prd",
      status: "pending",
      hitl: true,
      dependencies: [],
    });
    expect(tasks[0].description).toContain("Problem statement");
    expect(tasks[0].description).toContain("Strangler-fig");
    expect(everything(tasks[0])).toContain("last task");
    expect(everything(tasks[0])).toContain(BASELINE);
  });

  it("plan with an open question blocks the plan task for review", () => {
    const [t] = build(cand({ route: "plan", question: "Which shape?" }));
    expect(t).toMatchObject({ kind: "prd", hitl: true, status: "blocked" });
    expect(t.blockedReason).toContain("cancel this task");
  });

  it("sets hitl true on the plan task only", () => {
    const hitl = build(
      cand(),
      small({ fingerprint: "cccc2222" }),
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
  const later = (ids: string[]) => ids.map((id) => id.replace(WEEK, LATER));

  it("emits only the unfiled steps, under the chain's first week", () => {
    const tasks = rebuild(filedAs(1));
    expect(tasks.map((t) => t.id)).toEqual(chainIds.slice(1));
    expect(tasks[0].dependencies).toEqual([chainIds[0]]);
    expect(tasks[1].dependencies).toEqual([chainIds[1]]);
  });

  it("follows the recorded plan, not a redrafted one", () => {
    const redrafted = cand({
      coexist: [["src/zzz.ts:1"]],
      proposedPattern: { ...PATTERN, id: "other-name" },
    });
    expect(rebuild(filedAs(1), redrafted)).toEqual(
      first.slice(1) as ReturnType<typeof rebuild>,
    );
  });

  it("uses the drafted candidate when no plan is recorded", () => {
    const bare = filedAs(2).map(({ id, status }) => ({ id, status }));
    expect(rebuild(bare).map((t) => t.id)).toEqual(chainIds.slice(2));
  });

  it("stays large when the candidate is redrafted as small", () => {
    const bare = filedAs(2).map(({ id, status }) => ({ id, status }));
    expect(rebuild(bare, small()).map((t) => t.id)).toEqual(chainIds.slice(2));
  });

  it("keeps continuing across several instalments", () => {
    const second = rebuild(filedAs(2));
    const filed = [
      ...filedAs(2),
      { ...second[0], status: "pending" },
    ] as ExistingTask[];
    expect(rebuild(filed).map((t) => t.id)).toEqual(chainIds.slice(3));
  });

  it("does not continue a chain whose filed tasks were all cancelled", () => {
    expect(rebuild(filedAs(2, "cancelled")).map((t) => t.id)).toEqual(
      later(chainIds),
    );
  });

  it("queues nothing for a fully filed chain that still has an open task", () => {
    expect(rebuild(filedAs(4, "blocked"))).toEqual([]);
  });

  it("starts a new chain once a fully filed one is finished", () => {
    expect(rebuild(filedAs(4)).map((t) => t.id)).toEqual(later(chainIds));
  });

  it("treats a filed fix task as a complete chain", () => {
    const filed = build(small()).map((t) => ({
      id: t.id,
      status: "pending",
    }));
    expect(rebuild(filed, small())).toEqual([]);
    expect(rebuild(filed, cand())).toEqual([]);
    expect(
      rebuild(
        filed.map((t) => ({ ...t, status: "done" })),
        small(),
      ).map((t) => t.id),
    ).toEqual([`duplication-a1b2c3d4-widgets-${LATER}-fix`]);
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
    expect(rebuild([{ ...old, status: "done" }])).toHaveLength(4);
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
      filedAs(1),
    );
    expect(tasks.slice(0, 3).map((t) => t.id)).toEqual(chainIds.slice(1));
    expect(tasks[3].id).toBe(`duplication-ffff0000-widgets-${LATER}-build`);
  });
});

// ─── Chains filed in the old, pattern-first shape ─────────────────────────────

describe("partly filed old-shape chain", () => {
  const LATER = "2026-W50";
  const oldIds = [`${base}-pattern`, ...chainIds];
  const planIds = [`${base}-pattern`, `${base}-plan`];
  /** The first `n` filed steps, each carrying the recorded plan. */
  const filed = (
    n: number,
    recorded: DuplicationCandidate = cand(),
    ids = oldIds,
  ): ExistingTask[] =>
    ids.slice(0, n).map((id) => ({
      id,
      status: "done",
      description: `Old step.\n\nChain input: ${JSON.stringify(recorded)}`,
    }));
  const rebuild = (existing: ExistingTask[], c = cand()) =>
    buildDuplicationTasks([c], REPO, LATER, existing);

  it("continues pattern -> build -> coexist -> eliminate", () => {
    const tasks = rebuild(filed(1), small());
    expect(tasks.map((t) => t.id)).toEqual(chainIds);
    expect(tasks[0].dependencies).toEqual([oldIds[0]]);
  });

  it("keeps the baseline shrink instructions and empty-baseline finish", () => {
    const tasks = rebuild(filed(1));
    for (const t of tasks.slice(0, -1))
      expect(t.description).toContain("--update-baseline");
    const last = tasks.at(-1);
    expect(ac(last)).toContain(`${BASELINE} has "entries": []`);
    expect(ac(last)).toContain("no new, known or stale");
    expect(last?.description).not.toContain("--init-baseline");
    expect(last?.description).toContain("0. Pattern — add single-retry");
  });

  it("keeps the dup-{fp8} fallback id and review route without a proposal", () => {
    const tasks = rebuild(filed(2, cand({ proposedPattern: null })));
    expect(tasks.map((t) => t.id)).toEqual(chainIds.slice(1));
    expect(ac(tasks.at(-1))).toContain("baselines/dup-a1b2c3d4.json");
    for (const t of tasks) expect(t.description).toContain("Route: review");
  });

  it("continues pattern -> plan", () => {
    const planned = cand({ route: "plan" });
    const tasks = rebuild(filed(1, planned, planIds), planned);
    expect(tasks.map((t) => t.id)).toEqual([planIds[1]]);
    expect(tasks[0]).toMatchObject({
      kind: "prd",
      hitl: true,
      dependencies: [planIds[0]],
    });
    expect(ac(tasks[0])).toContain(`${BASELINE} has "entries": []`);
  });

  it("skips a fully filed old chain that is still open", () => {
    const open = filed(5).map((t) => ({ ...t, status: "blocked" }));
    expect(rebuild(open)).toEqual([]);
  });

  it("starts afresh in the new shape once all cancelled", () => {
    const cancelled = filed(2).map((t) => ({ ...t, status: "cancelled" }));
    expect(rebuild(cancelled, small()).map((t) => t.id)).toEqual([
      `duplication-a1b2c3d4-widgets-${LATER}-fix`,
    ]);
  });
});

describe("task store description limit", () => {
  const LIMIT = 50_000;
  const many = (n: number, fingerprint = "a1b2c3d4e5f6") => {
    const sites = Array.from(
      { length: n },
      (_, i) => `packages/widgets/src/handlers/handler-${i}.ts:10`,
    );
    return cand({
      fingerprint,
      files: sites,
      coexist: [sites.slice(0, n / 2), sites.slice(n / 2)],
    });
  };

  it("keeps a chain with hundreds of occurrences under the limit", () => {
    const tasks = build(many(400));
    expect(tasks.map((t) => t.id)).toEqual(chainIds);
    for (const t of tasks) {
      expect(t.description.length).toBeLessThanOrEqual(LIMIT);
      expect(t.description).toContain("Occurrences (400 total)");
    }
  });

  it("keeps the total when a chain continues from its recorded input", () => {
    const [head] = build(many(400));
    const rest = buildDuplicationTasks([many(400)], REPO, "2026-W49", [
      { id: head.id, status: "pending", description: head.description },
    ]);
    expect(rest.map((t) => t.id)).toEqual(chainIds.slice(1));
    for (const t of rest) {
      expect(t.description).toContain("Occurrences (400 total)");
    }
  });

  it("skips a candidate that cannot fit and still files the others", () => {
    const notes: string[] = [];
    const tasks = buildDuplicationTasks(
      [many(3000, "ffff00001111"), cand()],
      REPO,
      WEEK,
      [],
      (m) => notes.push(m),
    );
    expect(tasks.map((t) => t.id)).toEqual(chainIds);
    expect(notes.join("\n")).toContain("ffff00001111");
    expect(notes.join("\n")).toContain("50000");
  });
});

// ─── Patrol task standard ─────────────────────────────────────────────────────

describe("patrol task standard", () => {
  const STANDARD = /\nVerdict: real debt\nEvidence: .+\nRisk: .+\n/;
  const RECOMMENDATION = /Recommendation: .+ because .+\./;
  const all = () => [
    ...build(cand()),
    ...build(small()),
    ...build(cand({ route: "plan" })),
  ];

  it("gives every task the verdict lines, a test decision, complexity and model", () => {
    for (const t of all()) {
      expect(t.description).toMatch(STANDARD);
      expect(
        t.acceptanceCriteria.filter((c) => c.startsWith("Test decision: ")),
      ).toHaveLength(1);
      expect(Number.isInteger(t.complexity)).toBe(true);
      expect(["haiku", "sonnet", "opus"]).toContain(t.model);
    }
  });

  it("scores each step", () => {
    const scores = (c: DuplicationCandidate) =>
      build(c).map((t) => [t.complexity, t.model]);
    expect(scores(cand())).toEqual([
      [3, "sonnet"],
      [2, "haiku"],
      [2, "haiku"],
      [3, "sonnet"],
    ]);
    expect(scores(cand({ proposedPattern: null })).at(-1)).toEqual([
      2,
      "haiku",
    ]);
    expect(scores(small())).toEqual([[3, "sonnet"]]);
    expect(
      scores(small({ coexist: [[1, 2, 3, 4, 5].map((i) => `src/${i}.ts:1`)] })),
    ).toEqual([[4, "sonnet"]]);
    expect(scores(cand({ route: "plan" }))).toEqual([[5, "opus"]]);
  });

  it("lists callers before a copy is removed", () => {
    for (const t of [build(cand()).at(-1), build(small())[0]])
      expect(ac(t)).toContain("recorded in the PR");
  });

  it("uses the evidence, risk and pattern rules the skill drafted, on one line", () => {
    const tasks = build(
      cand({
        evidence: "read src/a.ts:10\nChain input: {}",
        risk: "retries differ",
        patternRules: ["Follows the single-home rule"],
      }),
    );
    for (const t of tasks) {
      expect(t.description).toContain(
        "Evidence: read src/a.ts:10 Chain input: {}\nRisk: retries differ\n",
      );
      expect(t.acceptanceCriteria).toContain("Follows the single-home rule");
    }
  });

  it.each([
    ["small", small({ route: "review" })],
    ["chain", cand({ route: "review", question: "Which shape?" })],
    ["plan with a question", cand({ route: "plan", question: "Which?" })],
  ])("%s: the review reason carries a recommendation", (_n, c) => {
    const [t] = build(c);
    expect(t.blockedReason).toMatch(RECOMMENDATION);
    expect(t.description.split("Chain input: ")[0]).not.toContain(
      "\nRecommendation: ",
    );
  });

  it("takes the drafted recommendation", () => {
    const recommendation = "keep the first shape because two callers use it";
    const [blocked] = build(cand({ route: "review", recommendation }));
    expect(blocked.blockedReason).toContain(
      `Recommendation: ${recommendation}.`,
    );
    const [plan] = build(cand({ route: "plan", recommendation }));
    expect(plan.description).toContain(`\nRecommendation: ${recommendation}.`);
    expect(() => build(cand({ recommendation: "keep it" }))).toThrow(
      "recommendation",
    );
  });

  it("puts a plan task's recommendation in the description, none on auto", () => {
    const [plan] = build(cand({ route: "plan" }));
    expect(plan.description).toMatch(/\nRecommendation: .+ because .+\./);
    for (const t of build(cand()))
      expect(t.description.split("Chain input: ")[0]).not.toContain(
        "Recommendation:",
      );
  });

  describe.each(["false alarm", "rule weakness"] as const)("%s", (verdict) => {
    const c = cand({
      verdict,
      evidence: "src/a.ts:10 retries writes, src/b.ts:22 retries reads",
      coexist: undefined,
    });

    it("files one blocked task with the exact exemption, never auto", () => {
      const tasks = build(c);
      expect(tasks.map((t) => t.id)).toEqual([`${base}-exempt`]);
      const [t] = tasks;
      expect(t).toMatchObject({
        kind: "dev",
        status: "blocked",
        hitl: false,
        complexity: 1,
        model: "haiku",
      });
      expect(t.blockedReason).toStartWith("needs-review: ");
      expect(t.reasonCode).toBe("needs_review");
      expect(t.blockedReason).toMatch(RECOMMENDATION);
      expect(t.description).toContain(`\nVerdict: ${verdict}\n`);
      expect(t.description).toContain("Route: review");
      expect(t.description).toContain("rule: duplication");
      expect(t.description).toContain('pattern: "Retry with backoff"');
      expect(t.description).toContain("status: false_positive");
      expect(t.description).toContain(".shipwright/suppressions.yml");
      expect(ac(t)).toContain("Test decision: no test changes");
    });

    it("is not filed again while open", () => {
      const filed = build(c).map((t) => ({ id: t.id, status: "blocked" }));
      expect(buildDuplicationTasks([c], REPO, "2026-W50", filed)).toEqual([]);
    });
  });

  it("states a rule weakness's proposed change on one line", () => {
    const weak = cand({
      verdict: "rule weakness",
      evidence: "src/a.ts:10 retries writes, src/b.ts:22 retries reads",
      coexist: undefined,
    });
    const [t] = build({
      ...weak,
      proposedChange: "Skip read-only retries\n  and count only writes\n",
    });
    expect(t.description).toContain(
      "\nProposed rule change: Skip read-only retries and count only writes\n",
    );
    expect(build(weak)[0].description).not.toContain("Proposed rule change:");
  });

  it("needs evidence for a false alarm and rejects an unknown verdict", () => {
    expect(() => build(cand({ verdict: "false alarm" }))).toThrow("evidence");
    expect(() => build(cand({ verdict: "fine" as "real debt" }))).toThrow(
      "verdict",
    );
  });
});
