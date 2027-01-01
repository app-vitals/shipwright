/**
 * Comparing two scored runs. The scores are made by the real scorer from
 * records written here, with a judge double that confirms every match: two
 * made-up reviewers, two defect cases, one clean case, three repetitions.
 */
import { describe, expect, test } from "bun:test";
import { compareScores, type Entry, formatComparison } from "./comparison.ts";
import type { Case } from "./format.ts";
import type { Judge } from "./judge.ts";
import { memoryCache } from "./judge-cache.ts";
import type { UnitRecord } from "./record.ts";
import { type ScoreInput, type Scores, scoreRun } from "./scoring.ts";
import { defectCase } from "./test-cases.ts";

const defect = (id: string, file: string) =>
  ({
    ...defectCase(),
    id,
    labels: [{ ...defectCase().labels[0], file, lines: { start: 5, end: 5 } }],
  }) as unknown as Case;

const CASES: Case[] = [
  defect("case-a", "src/a.ts"),
  defect("case-b", "src/b.ts"),
  {
    ...defectCase(),
    id: "case-c",
    kind: "clean",
    labels: undefined,
    cleanReason: "Made up.",
  } as unknown as Case,
];

const judge: Judge = {
  identity: { version: "1", model: "judge-model", promptHash: "sha256:j" },
  ask: async (prompt) => ({
    // A finding described "noise" is no real problem.
    decision: prompt.includes("noise") ? "no" : "yes",
    reportedModel: "judge-reported",
    costUsd: 0,
  }),
};

interface Plan {
  /** The repetitions in which each case gets a finding. */
  hits: Partial<Record<string, number[]>>;
  promptVersion?: string;
  publishable?: boolean;
  costUsd?: number | number[];
  /** Of every finding; 95 when not given. */
  confidence?: number;
  /** What the clean case's finding says, by repetition. */
  clean?: string[];
  /** What differs for a model other than the plan's own. */
  byModel?: Record<string, Partial<Plan>>;
  /** What differs in the record of case-a's first repetition. */
  firstUnit?: Partial<UnitRecord>;
}

interface RunPlan {
  reviewers: Record<string, Plan>;
  reported?: string;
  repetitions?: number;
}

const FILES: Record<string, string> = {
  "case-a": "src/a.ts",
  "case-b": "src/b.ts",
  "case-c": "src/c.ts",
};

async function scored(
  runId: string,
  { reviewers, reported = "model-1", repetitions = 3 }: RunPlan,
  over: Partial<ScoreInput> = {},
): Promise<Scores> {
  const records: UnitRecord[] = [];
  const units = Object.entries(reviewers).flatMap(([reviewerId, plan]) =>
    (over.models ?? ["alias"]).map((model) => ({
      reviewerId,
      model,
      plan: { ...plan, ...plan.byModel?.[model] },
    })),
  );
  for (const { reviewerId, model, plan } of units)
    for (const { id: caseId } of over.cases ?? CASES)
      for (let rep = 1; rep <= repetitions; rep++) {
        const description =
          caseId === "case-c"
            ? plan.clean?.[rep - 1]
            : plan.hits[caseId]?.includes(rep)
              ? "the defect"
              : undefined;
        const costUsd = Array.isArray(plan.costUsd)
          ? (plan.costUsd[rep - 1] as number)
          : (plan.costUsd ?? 0.1);
        records.push({
          runId,
          caseId,
          reviewerId,
          model,
          repetition: rep,
          setId: "made-up",
          setHash: "sha256:s",
          promptVersion: plan.promptVersion ?? "sha256:v1",
          spendComplete: true,
          versions: { harness: "1", plugin: null, client: "9" },
          attempts: [],
          status: "ok",
          rawResponse: JSON.stringify({
            findings: description
              ? [
                  {
                    title: "t",
                    file: FILES[caseId],
                    line: 5,
                    severity: "critical",
                    confidence: plan.confidence ?? 95,
                    description,
                  },
                ]
              : [],
            recommendation: "COMMENT",
          }),
          reportedModel: reported,
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cacheCreationInputTokens: 0,
            cacheReadInputTokens: 0,
          },
          costUsd,
          wallTimeMs: 10,
          error: null,
          ...(caseId === "case-a" && rep === 1 ? plan.firstUnit : {}),
        });
      }
  const { scores } = await scoreRun({
    runId,
    set: {
      id: "made-up",
      version: "1",
      purpose: "proof-of-concept",
      hash: "sha256:s",
      runHash: "sha256:s",
    },
    cases: CASES,
    reviewers: Object.entries(reviewers).map(([id, plan]) => ({
      id,
      type: "made-up:reviewer",
      promptVersion: plan.promptVersion ?? "sha256:v1",
      areas: [],
      publishable: plan.publishable ?? false,
    })),
    models: ["alias"],
    repetitions,
    records,
    groups: [],
    judge,
    cache: memoryCache(),
    diffOf: async () => "",
    checkFile: null,
    ...over,
  });
  return scores;
}

const ALL = [1, 2, 3];
const alpha: Plan = { hits: { "case-a": ALL } };
const steady: Plan = { hits: { "case-a": ALL, "case-b": ALL } };

const before = () => scored("run-1", { reviewers: { alpha, steady } });
/** Only alpha's instructions, and so its answers, differ. */
const after = () =>
  scored("run-2", {
    reviewers: {
      alpha: { hits: { "case-b": ALL }, promptVersion: "sha256:v2" },
      steady,
    },
  });

const privately = { private: true };
const of = (scores: ReturnType<typeof compareScores>, id: string) => {
  const found = scores.entries.find((e) => e.reviewer === id);
  if (!found) throw new Error(`no entry of ${id}`);
  return found;
};

describe("compareScores", () => {
  test("gives a reviewer's changes, and the cases gained and lost", async () => {
    const comparison = compareScores(await before(), await after(), privately);
    const entry = of(comparison, "alpha");
    expect(entry.model).toBe("alias");
    expect(entry.promptVersions).toEqual(["sha256:v1", "sha256:v2"]);
    expect(entry.catchRate).toMatchObject({ before: 0.5, after: 0.5 });
    expect(entry.gained).toEqual([
      { caseId: "case-b", before: 0, after: 3, of: 3 },
    ]);
    expect(entry.lost).toEqual([
      { caseId: "case-a", before: 3, after: 0, of: 3 },
    ]);
    expect(of(comparison, "steady").gained).toEqual([]);
    expect(of(comparison, "steady").lost).toEqual([]);
  });

  test("counts a case caught in more or fewer repetitions than before", async () => {
    const one = await scored("run-1", {
      reviewers: { alpha: { hits: { "case-a": [1, 2], "case-b": [1] } } },
    });
    const two = await scored("run-2", {
      reviewers: { alpha: { hits: { "case-a": [1], "case-b": [1, 2] } } },
    });
    const entry = of(compareScores(one, two, privately), "alpha");
    expect(entry.gained).toEqual([
      { caseId: "case-b", before: 1, after: 2, of: 3 },
    ]);
    expect(entry.lost).toEqual([
      { caseId: "case-a", before: 2, after: 1, of: 3 },
    ]);
  });

  test("counts findings below the confidence floor", async () => {
    const one = await scored("run-1", { reviewers: { alpha } });
    const two = await scored("run-2", {
      reviewers: { alpha: { ...steady, confidence: 50 } },
    });
    const entry = of(compareScores(one, two, privately), "alpha");
    expect(entry.catchRate).toMatchObject({ before: 0.5, after: 1 });
    expect(entry.gained).toEqual([
      { caseId: "case-b", before: 0, after: 3, of: 3 },
    ]);
  });

  test("gives the change in false-alarm share and cost", async () => {
    const one = await scored("run-1", {
      reviewers: {
        alpha: { ...alpha, clean: ["noise", "noise", "noise"], costUsd: 0.1 },
      },
    });
    const two = await scored("run-2", {
      reviewers: {
        alpha: { ...alpha, clean: ["real", "real", "real"], costUsd: 0.3 },
      },
    });
    const entry = of(compareScores(one, two, privately), "alpha");
    expect(entry.falseAlarmShare).toEqual({
      before: 1,
      after: 0,
      delta: -1,
      noise: "outside",
    });
    expect(entry.costUsdPerCase.before).toBeCloseTo(0.1);
    expect(entry.costUsdPerCase.delta).toBeCloseTo(0.2);
    expect(entry.costUsdPerCase.noise).toBe("outside");
  });

  test("marks a difference inside a run's own spread as noise", async () => {
    // Catch rate by repetition: 1, 0.5, 0.5, then 1, 1, 0.5.
    const one = await scored("run-1", {
      reviewers: {
        alpha: {
          hits: { "case-a": ALL, "case-b": [1] },
          clean: ["noise", "real", "noise"],
          costUsd: [0.1, 0.5, 0.1],
        },
      },
    });
    const two = await scored("run-2", {
      reviewers: {
        alpha: {
          hits: { "case-a": ALL, "case-b": [1, 2] },
          clean: ["noise", "noise", "noise"],
          costUsd: 0.25,
        },
      },
    });
    const entry = of(compareScores(one, two, privately), "alpha");
    expect(entry.catchRate.noise).toBe("within");
    expect(entry.falseAlarmShare.noise).toBe("within");
    expect(entry.costUsdPerCase.noise).toBe("within");
    const text = formatComparison(compareScores(one, two, privately));
    expect(text).toContain(
      "catch rate: 66.7% -> 83.3% (+16.7 points), within run-to-run noise",
    );
  });

  test("judges cost noise by each repetition's cost per case", async () => {
    // The change, 0.2, is inside the varied run's spread of 0.3 but not a
    // third of it.
    const varied = await scored("run-1", {
      reviewers: { alpha: { ...alpha, costUsd: [0.1, 0.4, 0.1] } },
    });
    const constant = await scored("run-2", {
      reviewers: { alpha: { ...alpha, costUsd: 0.4 } },
    });
    const cost = (one: Scores, two: Scores) =>
      of(compareScores(one, two, privately), "alpha").costUsdPerCase;
    expect(cost(varied, constant).delta).toBeCloseTo(0.2);
    expect(cost(varied, constant).noise).toBe("within");
    expect(cost(constant, varied).noise).toBe("within");
  });

  test("judges noise by either run's spread when the other is constant", async () => {
    const constant = await scored("run-1", {
      reviewers: {
        alpha: { ...alpha, clean: ["noise", "noise", "noise"], costUsd: 0.25 },
      },
    });
    // Catch rate by repetition: 1, 0.5, 0.5.
    const varied = await scored("run-2", {
      reviewers: {
        alpha: {
          hits: { "case-a": ALL, "case-b": [1] },
          clean: ["noise", "real", "noise"],
          costUsd: [0.1, 0.5, 0.1],
        },
      },
    });
    for (const [one, two] of [
      [constant, varied],
      [varied, constant],
    ] as const) {
      const entry = of(compareScores(one, two, privately), "alpha");
      expect(entry.catchRate.noise).toBe("within");
      expect(entry.falseAlarmShare.noise).toBe("within");
      expect(entry.costUsdPerCase.noise).toBe("within");
    }
  });

  test("judges noise only by repetitions that have a value", async () => {
    // A repetition that raised nothing on the clean case has no share.
    const withClean = (runId: string, clean: string[]) =>
      scored(runId, { reviewers: { alpha: { ...alpha, clean } } });
    const one = await withClean("run-1", ["noise"]);
    const share = (two: Scores) =>
      of(compareScores(one, two, privately), "alpha").falseAlarmShare;
    expect(share(await withClean("run-2", ["real"]))).toEqual({
      before: 1,
      after: 0,
      delta: -1,
      noise: "unknown",
    });
    // One run with two such repetitions is enough.
    const varied = await withClean("run-2", ["noise", "real", "noise"]);
    expect(share(varied).noise).toBe("within");
  });

  test("marks a difference wider than either run's own spread as real", async () => {
    // Both runs vary, and each change is larger than the wider spread but
    // smaller than the two added up. Catch rate: 0, 0.5, 0, then 1, 0.5, 1.
    const one = await scored("run-1", {
      reviewers: {
        alpha: { hits: { "case-a": [2] }, costUsd: [0.1, 0.2, 0.1] },
      },
    });
    const two = await scored("run-2", {
      reviewers: {
        alpha: {
          hits: { "case-a": ALL, "case-b": [1, 3] },
          costUsd: [0.25, 0.35, 0.25],
        },
      },
    });
    const entry = of(compareScores(one, two, privately), "alpha");
    expect(entry.catchRate.delta).toBeCloseTo(2 / 3);
    expect(entry.catchRate.noise).toBe("outside");
    expect(entry.costUsdPerCase.delta).toBeCloseTo(0.15);
    expect(entry.costUsdPerCase.noise).toBe("outside");
    // Such a change carries no label.
    expect(formatComparison(compareScores(one, two, privately))).toContain(
      "catch rate: 16.7% -> 83.3% (+66.7 points)\n",
    );
  });

  test("does not mark a change equal to the wider spread as noise", async () => {
    // Catch rate: 0, 0.5, 0.5, then 1, 1, 0.5: a change of exactly the spread.
    // The cost change computes to just under its spread, by rounding alone.
    const one = await scored("run-1", {
      reviewers: {
        alpha: { hits: { "case-a": [2, 3] }, costUsd: [0.1, 0.2, 0.3] },
      },
    });
    const two = await scored("run-2", {
      reviewers: {
        alpha: {
          hits: { "case-a": ALL, "case-b": [1, 2] },
          costUsd: [0.3, 0.4, 0.5],
        },
      },
    });
    const entry = of(compareScores(one, two, privately), "alpha");
    expect(entry.catchRate.delta).toBeCloseTo(0.5);
    expect(entry.catchRate.noise).toBe("outside");
    expect(entry.costUsdPerCase.delta).toBeCloseTo(0.2);
    expect(entry.costUsdPerCase.noise).toBe("outside");
  });

  test("does not judge noise from a single repetition", async () => {
    const plan = { repetitions: 1, reviewers: { alpha } };
    const comparison = compareScores(
      await scored("run-1", plan),
      await scored("run-2", plan),
      privately,
    );
    expect(of(comparison, "alpha").catchRate.noise).toBe("unknown");
    expect(formatComparison(comparison)).toContain(
      "catch rate: 50.0% -> 50.0% (+0.0 points), noise not judged\n",
    );
  });

  test("gives each model its own changes", async () => {
    const models = { models: ["alias", "other"] };
    const one = await scored(
      "run-1",
      {
        reviewers: {
          alpha: {
            hits: { "case-a": ALL },
            costUsd: 0.1,
            byModel: {
              other: { hits: { "case-a": ALL, "case-b": ALL }, costUsd: 0.5 },
            },
          },
        },
      },
      models,
    );
    const two = await scored(
      "run-2",
      {
        reviewers: {
          alpha: {
            hits: { "case-a": ALL, "case-b": ALL },
            costUsd: 0.2,
            byModel: { other: { hits: {}, costUsd: 0.9 } },
          },
        },
      },
      models,
    );
    const { entries } = compareScores(one, two, privately);
    expect(entries.map((e) => e.model)).toEqual(["alias", "other"]);
    const [alias, other] = entries as [Entry, Entry];

    expect(alias.catchRate).toMatchObject({ before: 0.5, after: 1 });
    expect(alias.costUsdPerCase.before).toBeCloseTo(0.1);
    expect(alias.costUsdPerCase.after).toBeCloseTo(0.2);
    expect(alias.gained).toEqual([
      { caseId: "case-b", before: 0, after: 3, of: 3 },
    ]);
    expect(alias.lost).toEqual([]);

    expect(other.catchRate).toMatchObject({ before: 1, after: 0 });
    expect(other.costUsdPerCase.before).toBeCloseTo(0.5);
    expect(other.costUsdPerCase.after).toBeCloseTo(0.9);
    expect(other.gained).toEqual([]);
    expect(other.lost).toEqual([
      { caseId: "case-a", before: 3, after: 0, of: 3 },
      { caseId: "case-b", before: 3, after: 0, of: 3 },
    ]);
  });

  test("names the reviewers only one run has", async () => {
    const one = await scored("run-1", { reviewers: { alpha, steady } });
    const two = await scored("run-2", { reviewers: { alpha } });
    const comparison = compareScores(one, two, privately);
    expect(comparison.entries.map((e) => e.reviewer)).toEqual(["alpha"]);
    expect(formatComparison(comparison)).toContain("only in run-1: steady");
    const reversed = compareScores(two, one, privately);
    expect(reversed.entries.map((e) => e.reviewer)).toEqual(["alpha"]);
    expect(formatComparison(reversed)).toContain("only in run-1: steady");
  });

  const refusal = async (
    plan: Partial<RunPlan>,
    over: Partial<ScoreInput> = {},
  ) => {
    const other = await scored(
      "run-2",
      { reviewers: { alpha }, ...plan },
      over,
    );
    const one = await scored("run-1", { reviewers: { alpha } });
    return () => compareScores(one, other, privately);
  };
  const set = {
    id: "made-up",
    version: "1",
    purpose: "proof-of-concept" as const,
    hash: "sha256:s",
    runHash: "sha256:s",
  };

  type Refused = [string, Partial<RunPlan>, Partial<ScoreInput>, string];
  const refused: Refused[] = [
    ["set hash", {}, { set: { ...set, hash: "sha256:t" } }, "set hash"],
    [
      "set hash at the run",
      {},
      { set: { ...set, runHash: "sha256:t" } },
      "set hash when run",
    ],
    ["set", {}, { set: { ...set, id: "other" } }, "set id"],
    ["cases", {}, { cases: CASES.slice(1) }, "cases"],
    ["reported model", { reported: "model-2" }, {}, "models as reported"],
    ["model aliases", {}, { models: ["alias", "other"] }, "models ("],
    ["repetition count", { repetitions: 2 }, {}, "repetitions"],
    ...Object.entries({
      version: "2",
      model: "other-model",
      promptHash: "sha256:k",
    }).map(
      ([key, value]): Refused => [
        `judge ${key}`,
        {},
        { judge: { ...judge, identity: { ...judge.identity, [key]: value } } },
        "judge",
      ],
    ),
  ];
  for (const [name, plan, over, message] of refused)
    test(`refuses runs that differ in ${name}, naming it`, async () => {
      const compare = await refusal(plan, over);
      expect(compare).toThrow("cannot be compared");
      expect(compare).toThrow(message);
    });
});

describe("formatComparison", () => {
  test("shows both prompt versions and the changes", async () => {
    const text = formatComparison(
      compareScores(await before(), await after(), privately),
    );
    expect(text.split("\n")[0]).toBe("private, not for publication");
    expect(text).toContain("prompt version: sha256:v1 -> sha256:v2");
    expect(text).toContain("catch rate: 50.0% -> 50.0% (+0.0 points)");
    expect(text).toContain("cases gained: case-b (0 -> 3 of 3)");
    expect(text).toContain("cases lost: case-a (3 -> 0 of 3)");
    expect(text).toContain("false-alarm share: n/a -> n/a");
    expect(text).toContain("cost per case: $0.1000 -> $0.1000 (+$0.0000)");
  });

  const textOf = async (first: Plan, second: Plan) =>
    formatComparison(
      compareScores(
        await scored("run-1", { reviewers: { alpha: first } }),
        await scored("run-2", { reviewers: { alpha: second } }),
        privately,
      ),
    );

  test("says when a run had failed units or unreported spend", async () => {
    const broken: Plan = {
      ...alpha,
      firstUnit: {
        status: "failed",
        rawResponse: null,
        error: "not valid",
        costUsd: null,
        usage: null,
        spendComplete: false,
      },
    };
    const worse = await textOf(alpha, broken);
    expect(worse).toMatch(/cost per case: .*a lower bound/);
    expect(worse).toContain("failed units: 0 -> 1");
    const better = await textOf(broken, alpha);
    expect(better).toMatch(/cost per case: .*a lower bound/);
    expect(better).toContain("failed units: 1 -> 0");
  });

  test("gives no such caveat for two complete runs", async () => {
    const text = await textOf(alpha, alpha);
    expect(text).not.toContain("a lower bound");
    expect(text).not.toContain("failed units");
  });
});

describe("the public comparison", () => {
  const open: Plan = { ...alpha, publishable: true };
  const hidden: Plan = {
    hits: { "case-b": ALL },
    promptVersion: "sha256:hidden",
    costUsd: 7.77,
  };
  const pair = async (reviewers: Record<string, Plan>) =>
    formatComparison(
      compareScores(
        await scored("run-1", { reviewers }),
        await scored("run-2", { reviewers }),
        { private: false },
      ),
    );

  test("is the same as if no other reviewer had run", async () => {
    const withOther = await pair({ open, hidden });
    expect(withOther).toBe(await pair({ open }));
    expect(withOther).toContain("open");
    expect(withOther).not.toContain("hidden");
    expect(withOther).not.toContain("7.77");
    expect(withOther).not.toContain("private");
  });

  test("leaves out a reviewer that only one run marks publishable", async () => {
    const one = await scored("run-1", {
      reviewers: { open, hidden: { ...hidden, publishable: true } },
    });
    const two = await scored("run-2", { reviewers: { open, hidden } });
    const text = formatComparison(compareScores(one, two, { private: false }));
    expect(text).not.toContain("hidden");
  });

  test("is refused when no reviewer is publishable in both", async () => {
    const one = await scored("run-1", { reviewers: { hidden } });
    const two = await scored("run-2", { reviewers: { hidden } });
    expect(() => compareScores(one, two, { private: false })).toThrow(
      "--private",
    );
  });
});
