/**
 * Scoring over recorded answers with a judge double. Two made-up reviewers, one
 * model unless a test adds a second, three repetitions, two defect cases and one
 * clean case, small enough to count by hand.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertSupportedSchema,
  type Schema,
  validate,
} from "../../plugins/shipwright/scripts/config-schemas.ts";
import schema from "../schemas/scores.schema.json" with { type: "json" };
import type { CheckFile } from "./check-file.ts";
import type { Case } from "./format.ts";
import type { Judge } from "./judge.ts";
import { memoryCache } from "./judge-cache.ts";
import type { UnitRecord } from "./record.ts";
import {
  type Row,
  type ScoredReviewer,
  type ScoreInput,
  scoreRun,
  type View,
} from "./scoring.ts";
import { defectCase } from "./test-cases.ts";

const defect = (
  id: string,
  file: string,
  start: number,
  end: number,
  category: string,
  areas: string[],
) =>
  ({
    ...defectCase(),
    id,
    labels: [
      {
        ...defectCase().labels[0],
        file,
        lines: { start, end },
        category,
        areas,
      },
    ],
  }) as unknown as Case;

const CASES: Case[] = [
  defect("case-a", "src/a.ts", 10, 12, "bug", ["logic"]),
  defect("case-b", "src/b.ts", 5, 5, "security", ["security"]),
  {
    ...defectCase(),
    id: "case-c",
    kind: "clean",
    labels: undefined,
    cleanReason: "Made up.",
  } as unknown as Case,
];

const finding = (
  file: string,
  line: number | null,
  description = "the defect",
  confidence = 90,
) => ({
  title: "t",
  file,
  line,
  severity: confidence >= 90 ? "critical" : "suggestion",
  confidence,
  description,
});

const record = (
  reviewerId: string,
  caseId: string,
  repetition: number,
  findings: ReturnType<typeof finding>[] | "failed",
): UnitRecord => {
  const failed = findings === "failed";
  return {
    runId: "run-1",
    caseId,
    reviewerId,
    model: "model-a",
    repetition,
    setId: "demo",
    setHash: "sha256:run",
    promptVersion: `${reviewerId}-v1`,
    spendComplete: true,
    versions: { harness: "1", plugin: `${reviewerId}-plugin`, client: "9" },
    attempts: [],
    status: failed ? "failed" : "ok",
    rawResponse: failed
      ? "nonsense"
      : JSON.stringify({ findings, recommendation: "COMMENT" }),
    reportedModel: `reported-${reviewerId}`,
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      cacheCreationInputTokens: 2,
      cacheReadInputTokens: 1,
    },
    costUsd: 0.1,
    wallTimeMs: 1000,
    error: failed ? "not valid" : null,
  };
};

const HIT_A = finding("src/a.ts", 14); // 2 lines after the label
const HIT_B = finding("src/b.ts", 5);

const RECORDS: UnitRecord[] = [
  record("alpha", "case-a", 1, [HIT_A]),
  record("alpha", "case-a", 2, [HIT_A]),
  record("alpha", "case-a", 3, [finding("src/other.ts", 11)]),
  record("alpha", "case-b", 1, [HIT_B]),
  record("alpha", "case-b", 2, []),
  record("alpha", "case-b", 3, []),
  record("alpha", "case-c", 1, [
    finding("src/c.ts", 1, "a real problem"),
    finding("src/c.ts", 9, "imagined", 60),
  ]),
  record("alpha", "case-c", 2, []),
  record("alpha", "case-c", 3, []),
  record("beta", "case-a", 1, "failed"),
  record("beta", "case-a", 2, [HIT_A]),
  record("beta", "case-a", 3, [finding("src/a.ts", 11, "wrong reason")]),
  record("beta", "case-b", 1, [finding("src/b.ts", 5, "the defect", 60)]),
  record("beta", "case-b", 2, [HIT_B]),
  record("beta", "case-b", 3, [HIT_B]),
  record("beta", "case-c", 1, []),
  record("beta", "case-c", 2, []),
  record("beta", "case-c", 3, []),
];

const REVIEWERS: ScoredReviewer[] = [
  {
    id: "alpha",
    type: "alpha-plugin:reviewer",
    promptVersion: "alpha-v1",
    areas: ["security"],
    publishable: true,
  },
  {
    id: "beta",
    type: "beta-plugin:reviewer",
    promptVersion: "beta-v1",
    areas: [],
    publishable: false,
  },
];

/** Says no to "wrong reason" and "imagined", yes to all else. */
function judge(prompts: string[] = []): Judge {
  return {
    identity: { version: "1", model: "judge-model", promptHash: "sha256:j" },
    async ask(prompt) {
      prompts.push(prompt);
      return {
        decision: /wrong reason|imagined/.test(prompt) ? "no" : "yes",
        reportedModel: "judge-reported",
        costUsd: 0.01,
      };
    },
  };
}

const input = (over: Partial<ScoreInput> = {}): ScoreInput => ({
  runId: "20270101T120000Z-abcd1234",
  set: {
    id: "demo",
    version: "1",
    purpose: "proof-of-concept",
    hash: "sha256:now",
    runHash: "sha256:run",
  },
  cases: CASES,
  reviewers: REVIEWERS,
  models: ["model-a"],
  repetitions: 3,
  records: RECORDS,
  groups: [{ name: "pair", members: ["alpha", "beta"] }],
  judge: judge(),
  cache: memoryCache(),
  diffOf: async () => "diff --git a/src/a.ts b/src/a.ts\n",
  checkFile: null,
  ...over,
});

const { scores } = await scoreRun(input());
const [all, publishable] = scores.views as [View, View];

function row(
  view: View,
  reviewer: string,
  cut: Row["cut"] = "all",
  by: Row["slice"]["by"] = "all",
  value: string | null = null,
): Row {
  const found = view.rows.find(
    (r) =>
      r.reviewer === reviewer &&
      r.cut === cut &&
      r.slice.by === by &&
      r.slice.value === value,
  );
  if (!found) throw new Error(`no row ${reviewer} ${cut} ${by} ${value}`);
  return found;
}
const alone = (r: Row) => r.catchesAlone?.byRepetition.map((b) => b.cases);

describe("matching", () => {
  test("a confirmed finding 2 lines from the label is a catch", () => {
    expect(row(all, "alpha").consistency[0]).toEqual({
      caseId: "case-a",
      caughtIn: 2,
      of: 3,
    });
  });

  test("the judge's no leaves it only pointed at the right place", () => {
    const beta = row(all, "beta", "all", "category", "bug");
    expect(beta.catchRate?.byRepetition).toEqual([0, 1, 0]);
    expect(beta.pointedRate?.byRepetition).toEqual([0, 1, 1]);
  });

  test("a finding in another file never counts, whatever the judge says", () => {
    const alpha = row(all, "alpha", "all", "category", "bug");
    expect(alpha.catchRate?.byRepetition).toEqual([1, 1, 0]);
    expect(alpha.pointedRate?.byRepetition).toEqual([1, 1, 0]);
    expect(alpha.unmatchedFindings).toBe(1);
  });

  test("the judge is not told who wrote a finding", async () => {
    const prompts: string[] = [];
    await scoreRun(input({ judge: judge(prompts) }));
    expect(prompts.length).toBeGreaterThan(0);
    expect(prompts.join()).not.toMatch(/alpha|beta|model-a/);
  });
});

describe("measures", () => {
  test("catch rate is the mean of the repetitions, with lowest and highest", () => {
    expect(row(all, "alpha").catchRate).toEqual({
      mean: 0.5,
      min: 0,
      max: 1,
      byRepetition: [1, 0.5, 0],
    });
  });

  test("catches alone equals the hand count", () => {
    expect(alone(row(all, "alpha"))).toEqual([["case-a"], [], []]);
    expect(alone(row(all, "beta"))).toEqual([[], ["case-b"], ["case-b"]]);
    expect(row(all, "beta").catchesAlone?.mean).toBeCloseTo(2 / 3);
  });

  test("findings per clean case and the false-alarm share", () => {
    expect(row(all, "alpha").clean).toEqual({
      cases: 1,
      answeredUnits: 3,
      findings: 2,
      findingsPerCase: 2 / 3,
      falseAlarms: 1,
      falseAlarmShare: 0.5,
    });
    expect(row(all, "beta").clean?.falseAlarmShare).toBeNull();
  });

  test("tokens, cost and time per case, and cost per catch", () => {
    const alpha = row(all, "alpha");
    expect(alpha.spend.tokensPerCase).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cacheCreationInputTokens: 2,
      cacheReadInputTokens: 1,
    });
    expect(alpha.spend.costUsdPerCase).toBeCloseTo(0.1);
    expect(alpha.spend.wallTimeMsPerCase).toBe(1000);
    expect(alpha.spend.complete).toBe(true);
    expect(alpha.costPerCatch).toBeCloseTo(0.3);
  });

  test("each repetition's cost per case and false-alarm share", async () => {
    const costs = [0.1, 0.4, 0.2];
    const records = RECORDS.map((r) => ({
      ...r,
      // Another reviewer's false alarm, in a repetition where alpha has none.
      ...(r.reviewerId === "beta" && r.caseId === "case-c" && r.repetition === 2
        ? record("beta", "case-c", 2, [finding("src/c.ts", 9, "imagined")])
        : {}),
      ...(r.reviewerId === "alpha" &&
      r.caseId === "case-c" &&
      r.repetition === 3
        ? record("alpha", "case-c", 3, [finding("src/c.ts", 9, "imagined")])
        : {}),
      costUsd: costs[r.repetition - 1] as number,
    }));
    const view = (await scoreRun(input({ records }))).scores.views[0] as View;
    const { perRepetition } = row(view, "alpha");
    expect(perRepetition?.costUsdPerCase).toHaveLength(3);
    for (const [i, cost] of costs.entries())
      expect(perRepetition?.costUsdPerCase[i]).toBeCloseTo(cost);
    expect(perRepetition?.falseAlarmShare).toEqual([0.5, null, 1]);
  });

  test("an unreported spend is marked as a lower bound", async () => {
    const records = RECORDS.map((r) =>
      r.reviewerId === "alpha"
        ? { ...r, usage: null, costUsd: null, spendComplete: false }
        : r,
    );
    const view = (await scoreRun(input({ records }))).scores.views[0] as View;
    const alpha = row(view, "alpha");
    expect(alpha.spend.complete).toBe(false);
    expect(alpha.spend.costUsdPerCase).toBeNull();
    expect(alpha.costPerCatch).toBeNull();
  });

  test("one unreported unit is enough to mark the spend a lower bound", async () => {
    const records = RECORDS.map((r) =>
      r.reviewerId === "alpha" && r.caseId === "case-a" && r.repetition === 1
        ? { ...r, costUsd: null, spendComplete: false }
        : r,
    );
    const view = (await scoreRun(input({ records }))).scores.views[0] as View;
    const { spend } = row(view, "alpha");
    expect(spend.complete).toBe(false);
    expect(spend.costUsdPerCase).toBeCloseTo(0.8 / 9);
  });

  test("a failed unit lowers the catch rate and is listed", () => {
    expect(row(all, "beta").catchRate?.byRepetition).toEqual([0.5, 1, 0.5]);
    expect(row(all, "beta").failedUnits).toBe(1);
    expect(all.failedUnits).toEqual([
      {
        caseId: "case-a",
        reviewerId: "beta",
        model: "model-a",
        repetition: 1,
      },
    ]);
  });

  test("a failed clean repetition is not counted as a quiet one", async () => {
    const cleanWith = async (failed: number[]) => {
      const records = RECORDS.map((r) =>
        r.reviewerId === "alpha" &&
        r.caseId === "case-c" &&
        failed.includes(r.repetition)
          ? record("alpha", "case-c", r.repetition, "failed")
          : r,
      );
      const { scores: out } = await scoreRun(input({ records }));
      return row(out.views[0] as View, "alpha").clean;
    };
    expect(await cleanWith([2])).toMatchObject({
      answeredUnits: 2,
      findings: 2,
      findingsPerCase: 1,
    });
    expect(await cleanWith([1, 2, 3])).toMatchObject({
      answeredUnits: 0,
      findings: 0,
      findingsPerCase: null,
    });
  });

  test("each model is scored from its own records alone", async () => {
    const on = (model: string, costUsd: number, records: UnitRecord[]) =>
      records.map((r) => ({ ...r, model, costUsd }));
    const { scores: out } = await scoreRun(
      input({
        cases: CASES.filter((c) => c.kind === "defect"),
        models: ["model-a", "model-b"],
        repetitions: 2,
        records: [
          ...on("model-a", 0.1, [
            record("alpha", "case-a", 1, [HIT_A]),
            record("alpha", "case-a", 2, [HIT_A]),
            record("alpha", "case-b", 1, []),
            record("alpha", "case-b", 2, [HIT_B]),
          ]),
          ...on("model-a", 0.2, [
            record("beta", "case-a", 1, []),
            record("beta", "case-a", 2, [HIT_A]),
            record("beta", "case-b", 1, [HIT_B]),
            record("beta", "case-b", 2, []),
          ]),
          ...on("model-b", 0.3, [
            record("alpha", "case-a", 1, []),
            record("alpha", "case-a", 2, []),
            record("alpha", "case-b", 1, [HIT_B]),
            record("alpha", "case-b", 2, []),
          ]),
          ...on("model-b", 0.4, [
            record("beta", "case-a", 1, "failed"),
            record("beta", "case-a", 2, []),
            record("beta", "case-b", 1, []),
            record("beta", "case-b", 2, [HIT_B]),
          ]),
        ],
      }),
    );
    const view = out.views[0] as View;
    const measures = (reviewer: string, model: string) => {
      const rows = view.rows.filter((r) => r.model === model);
      const found = row({ ...view, rows }, reviewer);
      return {
        catchRate: found.catchRate?.byRepetition,
        alone: alone(found),
        costUsdPerCase: found.spend.costUsdPerCase,
        failedUnits: found.failedUnits,
      };
    };
    expect(measures("alpha", "model-a")).toEqual({
      catchRate: [0.5, 1],
      alone: [["case-a"], ["case-b"]],
      costUsdPerCase: 0.1,
      failedUnits: 0,
    });
    expect(measures("beta", "model-a")).toEqual({
      catchRate: [0.5, 0.5],
      alone: [["case-b"], []],
      costUsdPerCase: 0.2,
      failedUnits: 0,
    });
    expect(measures("alpha", "model-b")).toEqual({
      catchRate: [0.5, 0],
      alone: [["case-b"], []],
      costUsdPerCase: 0.3,
      failedUnits: 0,
    });
    expect(measures("beta", "model-b")).toEqual({
      catchRate: [0, 0.5],
      alone: [[], ["case-b"]],
      costUsdPerCase: 0.4,
      failedUnits: 1,
    });
  });
});

describe("cut lines", () => {
  test("the floor drops findings below the default confidence", () => {
    expect(scores.confidenceFloor).toBe(75);
    const floor = row(all, "beta", "confidence-floor");
    expect(floor.catchRate?.byRepetition).toEqual([0, 1, 0.5]);
    expect(alone(row(all, "alpha", "confidence-floor"))).toEqual([
      ["case-a", "case-b"],
      [],
      [],
    ]);
    expect(row(all, "alpha", "confidence-floor").clean?.findings).toBe(1);
  });
});

describe("breakdowns", () => {
  test("by label category and by area", () => {
    const security = row(all, "beta", "all", "category", "security");
    expect(security.defectCases).toBe(1);
    expect(security.catchRate?.mean).toBe(1);
    expect(security.clean).toBeNull();
    expect(
      row(all, "alpha", "all", "area", "logic").catchRate?.byRepetition,
    ).toEqual([1, 1, 0]);
  });

  test("spend and failed units are those of the slice's cases alone", () => {
    const security = row(all, "beta", "all", "category", "security");
    expect(security.failedUnits).toBe(0);
    expect(security.spend.costUsdPerCase).toBeCloseTo(0.1);
    expect(security.costPerCatch).toBeCloseTo(0.1);
    const bug = row(all, "beta", "all", "category", "bug");
    expect(bug.failedUnits).toBe(1);
    expect(bug.spend.costUsdPerCase).toBeCloseTo(0.1);
    expect(bug.costPerCatch).toBeCloseTo(0.3);
  });

  test("a catch counts only in the slice of the label it caught", async () => {
    const bug = defect("case-ab", "src/a.ts", 10, 12, "bug", ["logic"]);
    const security = defect("case-ab", "src/a.ts", 200, 202, "security", [
      "security",
    ]);
    const { scores: out } = await scoreRun(
      input({
        cases: [
          {
            ...bug,
            labels: [...(bug.labels ?? []), ...(security.labels ?? [])],
          },
        ],
        repetitions: 1,
        records: [
          record("alpha", "case-ab", 1, [HIT_A]),
          record("beta", "case-ab", 1, []),
        ],
      }),
    );
    const rates = (category: string) => {
      const found = row(
        out.views[0] as View,
        "alpha",
        "all",
        "category",
        category,
      );
      return [found.catchRate?.mean, found.pointedRate?.mean];
    };
    expect(rates("bug")).toEqual([1, 1]);
    expect(rates("security")).toEqual([0, 0]);
  });

  test("inside and outside the areas a reviewer claims", () => {
    const inside = row(all, "alpha", "all", "claimed-areas", "inside");
    const outside = row(all, "alpha", "all", "claimed-areas", "outside");
    expect(inside.catchRate?.byRepetition).toEqual([1, 0, 0]);
    expect(outside.catchRate?.byRepetition).toEqual([1, 1, 0]);
    expect(
      all.rows.some(
        (r) => r.reviewer === "beta" && r.slice.by === "claimed-areas",
      ),
    ).toBe(false);
  });
});

describe("combined row", () => {
  test("is the union of the group's reviewers", () => {
    const pair = row(all, "pair");
    expect(pair.combined).toBe(true);
    expect(pair.members).toEqual(["alpha", "beta"]);
    expect(pair.catchRate?.byRepetition).toEqual([1, 1, 0.5]);
    expect(pair.consistency).toEqual([
      { caseId: "case-a", caughtIn: 2, of: 3 },
      { caseId: "case-b", caughtIn: 3, of: 3 },
    ]);
    expect(pair.spend.costUsdPerCase).toBeCloseTo(0.2);
    expect(pair.costPerCatch).toBeCloseTo(1.8 / 5);
  });

  test("counts a clean case repetition once, however many members answered", () => {
    expect(row(all, "pair").clean).toEqual({
      cases: 1,
      answeredUnits: 3,
      findings: 2,
      findingsPerCase: 2 / 3,
      falseAlarms: 1,
      falseAlarmShare: 0.5,
    });
  });

  test("catches alone for a group is against the reviewers outside it", () => {
    expect(alone(row(all, "pair"))).toEqual([
      ["case-a", "case-b"],
      ["case-a", "case-b"],
      ["case-b"],
    ]);
  });
});

describe("publishable-only view", () => {
  test("equals a score with the other reviewers' records removed", async () => {
    const without = await scoreRun(
      input({
        records: RECORDS.filter((r) => r.reviewerId === "alpha"),
        reviewers: REVIEWERS.filter((r) => r.id === "alpha"),
      }),
    );
    const { name, ...view } = publishable;
    const { name: _, ...expected } = without.scores.views[0] as View;
    expect(name).toBe("publishable");
    expect(view).toEqual(expected);
    expect(alone(row(publishable, "alpha"))).toEqual([
      ["case-a", "case-b"],
      ["case-a"],
      [],
    ]);
    expect(JSON.stringify(publishable)).not.toContain("beta");
  });

  test("its judge agreement leaves out the other reviewers' decisions", async () => {
    const onlyAlpha = {
      records: RECORDS.filter((r) => r.reviewerId === "alpha"),
      reviewers: REVIEWERS.filter((r) => r.id === "alpha"),
    };
    const { decisions } = await scoreRun(input());
    const alphas = new Set(
      (await scoreRun(input(onlyAlpha))).decisions.map((d) => d.key),
    );
    expect(alphas.size).toBeLessThan(decisions.length);
    const checkFile: CheckFile = {
      judge: judge().identity,
      instructions: "",
      decisions: decisions.map((d) => ({
        ...d,
        verdict: alphas.has(d.key) ? "agree" : "disagree",
      })),
    };
    const { scores: both } = await scoreRun(input({ checkFile }));
    const { scores: withoutBeta } = await scoreRun(
      input({ ...onlyAlpha, checkFile }),
    );
    expect(both.views[1]?.judgeCheck).toEqual({
      checked: true,
      agreed: alphas.size,
      sample: alphas.size,
      rate: 1,
    });
    expect(both.views[1]?.judgeCheck).toEqual(
      withoutBeta.views[0]?.judgeCheck as View["judgeCheck"],
    );
    expect(both.views[0]?.judgeCheck).toMatchObject({
      agreed: alphas.size,
      sample: decisions.length,
    });
  });

  test("is absent when no reviewer is publishable", async () => {
    const reviewers = REVIEWERS.map((r) => ({ ...r, publishable: false }));
    const { scores: none } = await scoreRun(input({ reviewers }));
    expect(none.views.map((v) => v.name)).toEqual(["all"]);
  });

  test("leaves out a group with no publishable member", async () => {
    const groups = [{ name: "private-one", members: ["beta"] }];
    const { scores: out } = await scoreRun(input({ groups }));
    expect(JSON.stringify(out.views[1])).not.toContain("private-one");
  });
});

describe("judge", () => {
  test("re-scoring with a warm cache makes no judge call", async () => {
    const cache = memoryCache();
    const first = await scoreRun(input({ cache }));
    const prompts: string[] = [];
    const second = await scoreRun(input({ cache, judge: judge(prompts) }));
    expect(prompts).toEqual([]);
    expect(second.scores).toEqual(first.scores);
  });

  test("with no check file the judge is unchecked", () => {
    expect(all.judgeCheck).toEqual({ checked: false });
  });

  test("the agreement of a check file is reported", async () => {
    const { decisions } = await scoreRun(input());
    const checkFile: CheckFile = {
      judge: judge().identity,
      instructions: "",
      decisions: decisions.map((d, i) => ({
        ...d,
        verdict: i === 0 ? "disagree" : "agree",
      })),
    };
    const { scores: checked } = await scoreRun(input({ checkFile }));
    expect(checked.views[0]?.judgeCheck).toEqual({
      checked: true,
      agreed: decisions.length - 1,
      sample: decisions.length,
      rate: (decisions.length - 1) / decisions.length,
    });
  });
});

describe("scores file", () => {
  test("repeats the set id, set hash and judge identity", () => {
    expect(scores.set).toMatchObject({
      id: "demo",
      hash: "sha256:now",
      runHash: "sha256:run",
    });
    expect(scores.judge).toEqual({
      ...judge().identity,
      reportedModels: ["judge-reported"],
    });
    expect(scores.runDate).toBe("2027-01-01");
    expect(all.models).toEqual([
      { alias: "model-a", reported: ["reported-alpha", "reported-beta"] },
    ]);
  });

  test("validates against its schema, which refuses a missing measure", () => {
    assertSupportedSchema(schema, "scores.schema.json");
    const check = (value: unknown) => validate(value, schema as Schema);
    expect(check(JSON.parse(JSON.stringify(scores)))).toEqual([]);
    const broken = JSON.parse(JSON.stringify(scores));
    delete broken.views[0].rows[0].catchesAlone;
    expect(check(broken).map((e) => e.field)).toEqual([
      "views[0].rows[0].catchesAlone",
    ]);
  });

  test("its floor is the review contract's default", () => {
    const contract = readFileSync(
      join(
        import.meta.dir,
        "../../plugins/shipwright/references/methodology-contracts/review.md",
      ),
      "utf8",
    );
    expect(contract).toContain(
      `\`min_confidence\` (default ${scores.confidenceFloor})`,
    );
  });
});
