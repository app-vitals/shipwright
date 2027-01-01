/**
 * Comparing two scored runs. The scores are made by the real scorer from
 * records written here, with a judge double that confirms every match: two
 * made-up reviewers, two defect cases, one clean case, three repetitions.
 */
import { describe, expect, test } from "bun:test";
import { compareScores, formatComparison } from "./comparison.ts";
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
  /** What the clean case's finding says, by repetition. */
  clean?: string[];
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
  for (const [reviewerId, plan] of Object.entries(reviewers))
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
          model: "alias",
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
                    confidence: 95,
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

  test("does not judge noise from a single repetition", async () => {
    const plan = { repetitions: 1, reviewers: { alpha } };
    const entry = of(
      compareScores(
        await scored("run-1", plan),
        await scored("run-2", plan),
        privately,
      ),
      "alpha",
    );
    expect(entry.catchRate.noise).toBe("unknown");
  });

  test("names the reviewers only one run has", async () => {
    const one = await scored("run-1", { reviewers: { alpha, steady } });
    const two = await scored("run-2", { reviewers: { alpha } });
    const comparison = compareScores(one, two, privately);
    expect(comparison.entries.map((e) => e.reviewer)).toEqual(["alpha"]);
    expect(formatComparison(comparison)).toContain("only in run-1: steady");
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

  const refused: [string, Partial<RunPlan>, Partial<ScoreInput>, string][] = [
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
    [
      "judge",
      {},
      {
        judge: {
          ...judge,
          identity: { ...judge.identity, promptHash: "sha256:k" },
        },
      },
      "judge",
    ],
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
