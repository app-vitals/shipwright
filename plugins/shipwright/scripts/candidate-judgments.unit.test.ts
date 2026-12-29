import { describe, expect, it } from "bun:test";
import {
  applyVerdicts,
  type CandidatePattern,
  candidateRuleIds,
  fingerprint,
  groupCandidates,
  isLiveDismissal,
  type PatrolFindingRow,
  planPending,
  REJUDGE_DAYS,
  type Verdict,
} from "./candidate-judgments.ts";
import { planClose } from "./patrol-close.ts";
import { planPatternTasks } from "./pattern-tasks.ts";

const NOW = new Date("2026-12-29T00:00:00.000Z");
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY).toISOString();
const REPO = "acme/widgets";

const pattern = (
  hits: [file: string, line: number, snippet: string][],
  id = "role-names",
): CandidatePattern => ({
  id,
  severity: "high",
  route: "review",
  hits: hits.map(([file, line, snippet]) => ({ file, line, snippet })),
});

const LINE = 'if (user.role === "owner") {';
const one = () => groupCandidates([pattern([["src/a.ts", 3, LINE]])]);

const row = (
  over: Partial<PatrolFindingRow> & { detail?: Record<string, unknown> } = {},
): PatrolFindingRow => ({
  fingerprint: one()[0].fingerprint,
  status: "suppressed",
  ...over,
  detail: {
    kind: "candidate-dismissal",
    reason: "display only",
    dismissedAt: daysAgo(1),
    occurrences: 1,
    ...over.detail,
  },
});

const dismiss = (fp: string, reason = "display only"): Verdict => ({
  fingerprint: fp,
  verdict: "dismissed",
  reason,
});
const real = (fp: string, over: Record<string, unknown> = {}): Verdict =>
  ({
    fingerprint: fp,
    verdict: "real",
    reason: "the handler decides access itself",
    risk: "a new route can miss the check",
    fix: "obvious",
    changes: [],
    ...over,
  }) as Verdict;

const run = (
  patterns: CandidatePattern[],
  verdicts: Verdict[],
  rows: PatrolFindingRow[] = [],
) => {
  const groups = groupCandidates(patterns);
  return applyVerdicts(groups, planPending(groups, rows, NOW), verdicts, NOW);
};

describe("fingerprint", () => {
  it("is stable and keyed by rule, file and line text", () => {
    const base = fingerprint("r", "src/a.ts", LINE);
    expect(fingerprint("r", "src/a.ts", LINE)).toBe(base);
    expect(fingerprint("other", "src/a.ts", LINE)).not.toBe(base);
    expect(fingerprint("r", "src/b.ts", LINE)).not.toBe(base);
    expect(fingerprint("r", "src/a.ts", `${LINE} // x`)).not.toBe(base);
    // no field can bleed into the next
    expect(fingerprint("r", "a", "bc")).not.toBe(fingerprint("r", "ab", "c"));
  });

  it("ignores a moved line and never holds the line text", () => {
    const [a] = groupCandidates([pattern([["src/a.ts", 3, LINE]])]);
    const [b] = groupCandidates([pattern([["src/a.ts", 90, LINE]])]);
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.fingerprint).toMatch(/^candidate-[0-9a-f]{64}$/);
  });

  it("groups the same line appearing twice in a file as one candidate", () => {
    const groups = groupCandidates([
      pattern([
        ["src/a.ts", 9, LINE],
        ["src/a.ts", 3, LINE],
        ["src/b.ts", 3, LINE],
      ]),
    ]);
    expect(groups.map((g) => [g.file, g.lines])).toEqual([
      ["src/a.ts", [3, 9]],
      ["src/b.ts", [3]],
    ]);
  });
});

describe("a stored dismissal", () => {
  it("holds for 90 days, then the candidate is judged again", () => {
    expect(REJUDGE_DAYS).toBe(90);
    const [g] = one();
    const at = (iso: string) =>
      isLiveDismissal(row({ detail: { dismissedAt: iso } }), g, NOW);
    expect(at(daysAgo(0))).toBe(true);
    expect(at(new Date(NOW.getTime() - 90 * DAY + 1).toISOString())).toBe(true);
    expect(at(daysAgo(90))).toBe(false);
    expect(at(daysAgo(400))).toBe(false);
  });

  it("does not hold without a readable date, a reason or the suppressed status", () => {
    const [g] = one();
    for (const bad of [
      row({ detail: { dismissedAt: "soon" } }),
      row({ detail: { dismissedAt: undefined } }),
      row({ detail: { dismissedAt: daysAgo(-2) } }),
      row({ detail: { reason: "" } }),
      row({ detail: { kind: "other" } }),
      row({ status: "open" }),
      { ...row(), detail: null },
    ])
      expect(isLiveDismissal(bad, g, NOW)).toBe(false);
  });

  it("is not asked about again while it holds", () => {
    const plan = planPending(one(), [row()], NOW);
    expect(plan.toJudge).toEqual([]);
    expect(plan.stillDismissed).toEqual([
      expect.objectContaining({
        file: "src/a.ts",
        reason: "display only",
        dismissedAt: daysAgo(1),
      }),
    ]);
  });

  it("no longer covers the candidate once its line changes", () => {
    const changed = groupCandidates([
      pattern([["src/a.ts", 3, LINE.replace("owner", "admin")]]),
    ]);
    const plan = planPending(changed, [row()], NOW);
    expect(plan.toJudge.map((c) => c.file)).toEqual(["src/a.ts"]);
    expect(plan.stillDismissed).toEqual([]);
  });

  it("no longer covers the line when another copy of it is added", () => {
    const twice = groupCandidates([
      pattern([
        ["src/a.ts", 3, LINE],
        ["src/a.ts", 9, LINE],
      ]),
    ]);
    expect(planPending(twice, [row()], NOW).toJudge).toHaveLength(1);
    const both = row({ detail: { occurrences: 2 } });
    expect(planPending(twice, [both], NOW).toJudge).toEqual([]);
    expect(planPending(one(), [both], NOW).toJudge).toEqual([]);
  });

  it("asks without printing the line text", () => {
    const plan = planPending(one(), [], NOW);
    expect(plan.toJudge).toHaveLength(1);
    expect(JSON.stringify(plan)).not.toContain("user.role");
  });
});

describe("verdicts", () => {
  const fp = one()[0].fingerprint;
  const patterns = [pattern([["src/a.ts", 3, LINE]])];

  it("turns a real candidate into a finding with file, reason and risk", () => {
    const out = run(patterns, [real(fp)]);
    expect(out.findings).toEqual([
      expect.objectContaining({
        ruleId: "pattern:role-names",
        patternId: "role-names",
        symbol: "role-names",
        severity: "high",
        route: "auto",
        file: "src/a.ts",
        candidates: [
          {
            file: "src/a.ts",
            lines: [3],
            reason: "the handler decides access itself",
            risk: "a new route can miss the check",
          },
        ],
      }),
    ]);
    expect(out.skippedRules).toEqual([]);
    expect(JSON.stringify(out)).not.toContain("user.role");
  });

  it("routes access, feature and blocking changes to planning, however obvious", () => {
    for (const change of ["access", "feature", "blocking"]) {
      const [f] = run(patterns, [real(fp, { changes: [change] })]).findings;
      expect(f.route).toBe("hitl");
      expect(f.ruleId).toBe("pattern:role-names.plan");
    }
    const [f] = run(patterns, [real(fp, { fix: "unclear" })]).findings;
    expect(f.route).toBe("review");
    expect(f.ruleId).toBe("pattern:role-names.review");
  });

  it("splits one pattern's candidates by route", () => {
    const two = [
      pattern([
        ["src/a.ts", 3, LINE],
        ["src/b.ts", 4, LINE],
      ]),
    ];
    const [a, b] = groupCandidates(two);
    const out = run(two, [
      real(a.fingerprint),
      real(b.fingerprint, { changes: ["access"] }),
    ]);
    expect(out.findings.map((f) => [f.ruleId, f.file])).toEqual([
      ["pattern:role-names", "src/a.ts"],
      ["pattern:role-names.plan", "src/b.ts"],
    ]);
  });

  it("reports no finding when every candidate is dismissed, and says why", () => {
    const out = run(patterns, [dismiss(fp)]);
    expect(out.findings).toEqual([]);
    expect(out.dismissed).toEqual([
      expect.objectContaining({
        file: "src/a.ts",
        lines: [3],
        reason: "display only",
        dismissedAt: NOW.toISOString(),
      }),
    ]);
    expect(out.unjudged).toEqual([]);
  });

  it("keeps a candidate with no verdict as unjudged and its rule as skipped", () => {
    const out = run(patterns, []);
    expect(out.unjudged.map((u) => u.file)).toEqual(["src/a.ts"]);
    expect(out.skippedRules).toEqual(candidateRuleIds("role-names"));
  });

  it("does not count a still-dismissed candidate as unjudged or skip its rule", () => {
    const out = run(patterns, [], [row()]);
    expect(out.unjudged).toEqual([]);
    expect(out.skippedRules).toEqual([]);
    expect(out.findings).toEqual([]);
    expect(out.stillDismissed).toHaveLength(1);
  });

  it("refuses bad verdicts as a whole, naming no text from them", () => {
    const secretish = `hunter${22}hunter`;
    const line = `if (key === "${secretish}") {`;
    const p = [pattern([["src/a.ts", 3, line]])];
    const id = groupCandidates(p)[0].fingerprint;
    for (const bad of [
      dismiss("candidate-unknown"),
      dismiss(id, "  "),
      dismiss(id, "x".repeat(301)),
      dismiss(id, `it equals ${secretish}`),
      real(id, { risk: "" }),
      real(id, { risk: `leaks ${secretish}` }),
      real(id, { fix: undefined }),
      real(id, { changes: undefined }),
      real(id, { changes: ["other"] }),
      { fingerprint: id, verdict: "maybe", reason: "x" } as unknown as Verdict,
      null as unknown as Verdict,
    ]) {
      let message = "";
      try {
        run(p, [bad]);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toContain("invalid verdicts");
      expect(message).not.toContain(secretish);
    }
    expect(() => run(p, [dismiss(id), dismiss(id)])).toThrow("more than one");
  });

  it("refuses a reason quoting a digit-free literal from the line", () => {
    const passphrase = "correct-horse-battery";
    const p = [pattern([["src/a.ts", 3, `if (key === "${passphrase}") {`]])];
    const id = groupCandidates(p)[0].fingerprint;
    expect(() => run(p, [dismiss(id, `it equals ${passphrase}`)])).toThrow(
      "secret",
    );
  });

  it("refuses a reason holding a token from outside the matched line", () => {
    const token = `gh${"p_"}${"a1B2".repeat(9)}`;
    expect(() => run(patterns, [dismiss(fp, `see ${token}`)])).toThrow(
      "secret",
    );
  });

  it("lets a reason name the file of a forbidden-path hit", () => {
    const path = "src/v2/legacy1.md";
    const p = [pattern([[path, 1, path]])];
    const id = groupCandidates(p)[0].fingerprint;
    expect(run(p, [dismiss(id, `${path} is prose`)]).dismissed).toHaveLength(1);
  });
});

describe("tasks and the close rule", () => {
  const patterns = [
    pattern([
      ["src/a.ts", 3, LINE],
      ["src/b.ts", 4, LINE],
    ]),
  ];
  const [a, b] = groupCandidates(patterns);
  const plan = (verdicts: Verdict[], active: string[] = []) =>
    planPatternTasks(
      run(patterns, verdicts).findings,
      REPO,
      "2026-W52",
      active,
    );
  const close = (verdicts: Verdict[], ids: string[]) => {
    const out = run(patterns, verdicts);
    return planClose(
      "entropy",
      REPO,
      {
        scan: "entropy-scan",
        outcome: "ok",
        reported: out.findings.map((f) => f.ruleId),
        skipped: out.skippedRules,
      },
      ids.map((id) => ({
        id,
        status: "pending",
        source: "entropy-fix",
        repo: REPO,
      })),
    ).close.map((c) => c.id);
  };

  it("queues an obvious fix for the loop and an access change for planning", () => {
    const tasks = plan([
      real(a.fingerprint),
      real(b.fingerprint, { changes: ["access"] }),
    ]);
    expect(tasks).toEqual([
      expect.objectContaining({
        id: "entropy-pattern-role-names-widgets-2026-W52",
        kind: "dev",
        status: "pending",
        hitl: false,
      }),
      expect.objectContaining({
        id: "entropy-pattern-role-names.plan-widgets-2026-W52",
        kind: "prd",
        status: "pending",
        hitl: true,
      }),
    ]);
    expect(tasks[0].description).toContain("src/a.ts:3");
    expect(tasks[0].description).toContain("the handler decides access itself");
    expect(tasks[0].description).toContain("a new route can miss the check");
    expect(tasks[0].description).not.toContain("src/b.ts");
    expect(tasks[0].acceptanceCriteria.join("\n")).not.toContain("baseline");
    expect(JSON.stringify(tasks)).not.toContain("user.role");
  });

  it("does not queue the same route again while its task is active", () => {
    const verdicts = [
      real(a.fingerprint),
      real(b.fingerprint, { changes: ["access"] }),
    ];
    const [first] = plan(verdicts);
    expect(plan(verdicts, [first.id]).map((t) => t.id)).toEqual([
      "entropy-pattern-role-names.plan-widgets-2026-W52",
    ]);
  });

  const ids = [
    "entropy-pattern-role-names-widgets-2026-W40",
    "entropy-pattern-role-names.review-widgets-2026-W40",
    "entropy-pattern-role-names.plan-widgets-2026-W40",
  ];

  it("closes earlier unstarted tasks once every candidate is dismissed", () => {
    expect(
      close([dismiss(a.fingerprint), dismiss(b.fingerprint)], ids),
    ).toEqual(ids);
  });

  it("closes nothing for a pattern with an unjudged candidate", () => {
    expect(close([dismiss(a.fingerprint)], ids)).toEqual([]);
  });
});
