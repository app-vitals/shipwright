/**
 * metrics/src/providers/plan-grouping.unit.test.ts
 * Unit: the back-to-the-plan grouping helpers — pure, no I/O.
 */

import { describe, expect, test } from "bun:test";
import type {
  PlanDocumentRecord,
  PlanTaskRecord,
  VerdictPrRecord,
} from "../lib/task-store-client.ts";
import {
  groupOutcomes,
  listPlans,
  MIN_PLAN_TASKS,
  prVerdictKey,
  tallyTask,
  verdictIndex,
} from "./plan-grouping.ts";

const task = (
  id: string,
  extra: Partial<PlanTaskRecord> = {},
): PlanTaskRecord =>
  ({ id, repo: "org/a", pr: null, ...extra }) as PlanTaskRecord;

const pr = (
  n: number,
  verdict: Partial<VerdictPrRecord>,
  repo = "org/a",
): VerdictPrRecord => ({ repo, prNumber: n, ...verdict });

const PERFECT = {
  verdictOutcome: "perfect",
  verdictCommits: "pass",
  verdictCi: "pass",
  verdictReview: "pass",
} as const;
const MISSED = {
  verdictOutcome: "missed",
  verdictCommits: "pass",
  verdictCi: "miss",
  verdictReview: "unknown",
} as const;

describe("tallyTask", () => {
  const zero = () => ({
    tasks: 0,
    commits: { pass: 0, known: 0 },
    ci: { pass: 0, known: 0 },
    review: { pass: 0, known: 0 },
    overall: { pass: 0, known: 0 },
  });

  test("a perfect verdict passes every part and the overall", () => {
    const c = zero();
    tallyTask(c, pr(1, PERFECT));
    expect(c).toEqual({
      tasks: 1,
      commits: { pass: 1, known: 1 },
      ci: { pass: 1, known: 1 },
      review: { pass: 1, known: 1 },
      overall: { pass: 1, known: 1 },
    });
  });

  test("a missed verdict counts an unknown part in no rate", () => {
    const c = zero();
    tallyTask(c, pr(1, MISSED));
    expect(c.commits).toEqual({ pass: 1, known: 1 });
    expect(c.ci).toEqual({ pass: 0, known: 1 });
    expect(c.review).toEqual({ pass: 0, known: 0 });
    expect(c.overall).toEqual({ pass: 0, known: 1 });
  });

  test.each([
    ["no PR record", undefined],
    ["blank verdict", pr(1, { ...PERFECT, verdictOutcome: "blank" })],
    ["null verdict", pr(1, {})],
    [
      "closed without merge",
      pr(1, { ...PERFECT, verdictOutcome: "closed_without_merge" }),
    ],
  ])("%s counts in the task total and in no rate", (_n, verdict) => {
    const c = zero();
    tallyTask(c, verdict);
    expect(c).toEqual({ ...zero(), tasks: 1 });
  });
});

describe("verdictIndex", () => {
  test("joins by repo and PR number; same number in another repo is distinct", () => {
    const idx = verdictIndex([pr(5, PERFECT), pr(5, MISSED, "org/b")]);
    expect(idx.get(prVerdictKey("org/a", 5))?.verdictOutcome).toBe("perfect");
    expect(idx.get(prVerdictKey("org/b", 5))?.verdictOutcome).toBe("missed");
    expect(idx.get(prVerdictKey("org/c", 5))).toBeUndefined();
  });
});

describe("groupOutcomes", () => {
  const idx = verdictIndex([pr(7, PERFECT), pr(8, MISSED)]);

  test("two tasks sharing a PR each take its verdict", () => {
    const rows = groupOutcomes(
      [
        task("A", { pr: 7, complexity: 2 }),
        task("B", { pr: 7, complexity: 2 }),
      ],
      idx,
      (t) => (t.complexity == null ? null : String(t.complexity)),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].tasks).toBe(2);
    expect(rows[0].overall).toEqual({ pass: 2, known: 2 });
  });

  test("a task with no PR is counted in tasks and no rate", () => {
    const rows = groupOutcomes(
      [task("A", { pr: 7, model: "m" }), task("B", { pr: null, model: "m" })],
      idx,
      (t) => t.model ?? null,
    );
    expect(rows[0].tasks).toBe(2);
    expect(rows[0].overall).toEqual({ pass: 1, known: 1 });
  });

  test("orders numeric keys ascending, null key last", () => {
    const rows = groupOutcomes(
      [
        task("A", { complexity: 10 }),
        task("B", { complexity: 2 }),
        task("C", { complexity: null }),
      ],
      idx,
      (t) => (t.complexity == null ? null : String(t.complexity)),
    );
    expect(rows.map((r) => r.key)).toEqual(["2", "10", null]);
  });
});

describe("listPlans", () => {
  const manyTasks = (planId: string, n: number, extra = {}) =>
    Array.from({ length: n }, (_, i) =>
      task(`${planId}-${i}`, {
        planDocumentId: planId,
        session: "s",
        ...extra,
      }),
    );
  const doc = (id: string, extra: Partial<PlanDocumentRecord> = {}) =>
    ({ id, session: "s", kind: "plan", ...extra }) as PlanDocumentRecord;

  test("threshold is ten tasks: nine omitted, ten listed", () => {
    expect(MIN_PLAN_TASKS).toBe(10);
    const plans = listPlans(
      [...manyTasks("p9", 9), ...manyTasks("p10", 10)],
      [doc("p9"), doc("p10")],
      verdictIndex([]),
    );
    expect(plans.map((p) => p.planDocumentId)).toEqual(["p10"]);
  });

  test("carries stamp; a document with no stamp is unstamped", () => {
    const plans = listPlans(
      [...manyTasks("st", 10), ...manyTasks("un", 10)],
      [
        doc("st", {
          pluginVersion: "1.2.3",
          model: "claude-x",
          ranBy: "person",
        }),
        doc("un"),
      ],
      verdictIndex([]),
    );
    const st = plans.find((p) => p.planDocumentId === "st");
    const un = plans.find((p) => p.planDocumentId === "un");
    expect(st).toMatchObject({
      stamped: true,
      pluginVersion: "1.2.3",
      model: "claude-x",
      ranBy: "person",
      session: "s",
    });
    expect(un).toMatchObject({
      stamped: false,
      pluginVersion: null,
      model: null,
      ranBy: null,
    });
  });

  test("a plan with no document row is listed as unstamped", () => {
    const plans = listPlans(manyTasks("gone", 10), [], verdictIndex([]));
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ stamped: false, session: "s" });
  });

  test("share perfect is pass out of known; worst plans first", () => {
    const idx = verdictIndex([pr(1, PERFECT), pr(2, MISSED)]);
    const good = manyTasks("good", 10, { pr: 1 });
    const bad = manyTasks("bad", 10, { pr: 2 });
    const plans = listPlans([...good, ...bad], [doc("good"), doc("bad")], idx);
    expect(plans.map((p) => p.planDocumentId)).toEqual(["bad", "good"]);
    expect(plans[0].perfect).toEqual({ pass: 0, known: 10 });
    expect(plans[1].perfect).toEqual({ pass: 10, known: 10 });
  });

  test("tasks with no plan link are not part of any plan", () => {
    expect(
      listPlans(
        manyTasks("x", 10, { planDocumentId: null }),
        [],
        verdictIndex([]),
      ),
    ).toEqual([]);
  });
});
