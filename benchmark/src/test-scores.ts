/**
 * Made-up scores for the report's tests, worked out by the real scorer over the
 * fixture set: one publishable reviewer and one that is not, whose every string
 * carries `zulu` so that any trace of it can be searched for.
 */
import type { CheckFile } from "./check-file.ts";
import type { Judge } from "./judge.ts";
import { memoryCache } from "./judge-cache.ts";
import type { UnitRecord } from "./record.ts";
import {
  type ScoredReviewer,
  type ScoreInput,
  type Scores,
  scoreRun,
} from "./scoring.ts";
import { loadSet } from "./set-loader.ts";

const loaded = loadSet("fixture");
if (!loaded.ok) throw new Error("the fixture set does not load");
export const FIXTURE = loaded;

export const RUN_ID = "20270101T120000Z-abcd1234";

const reviewer = (
  id: string,
  publishable: boolean,
  areas: string[],
): ScoredReviewer => ({
  id,
  type: `${id}-plugin:reviewer`,
  promptVersion: `${id}-version`,
  areas,
  publishable,
});

export const OPEN = reviewer("alpha", true, ["security"]);
export const HIDDEN = reviewer("zulu", false, ["zulu-area"]);

/** Every defect case's first label, as a finding that points at it. */
const hits = (caseId: string, who: string, confidence: number) =>
  (FIXTURE.cases.find((c) => c.id === caseId)?.labels ?? [])
    .slice(0, 1)
    .map((label) => ({
      title: `found by ${who}`,
      file: label.file,
      line: label.lines.start,
      severity: confidence >= 90 ? "critical" : "suggestion",
      confidence,
      description: `${who} saw it`,
    }));

function record(
  who: ScoredReviewer,
  caseId: string,
  model: string,
  repetition: number,
): UnitRecord {
  const hidden = who.id === HIDDEN.id;
  // The hidden one fails a unit, and reports other models, versions and cost.
  const failed = hidden && repetition === 2;
  const defects = FIXTURE.cases.filter((c) => c.kind === "defect");
  // The open one catches the first defect case; the hidden one, all of them.
  const catches = hidden || caseId === defects[0]?.id;
  return {
    runId: RUN_ID,
    caseId,
    reviewerId: who.id,
    model,
    repetition,
    setId: FIXTURE.set.id,
    setHash: FIXTURE.set.contentHash,
    promptVersion: who.promptVersion,
    promptLabel: `${who.id}-label`,
    spendComplete: true,
    versions: {
      harness: "1",
      plugin: `${who.id}-plugin-1`,
      client: hidden ? "zulu-client" : "9",
    },
    attempts: [],
    status: failed ? "failed" : "ok",
    rawResponse: failed
      ? "nonsense"
      : JSON.stringify({
          findings: catches ? hits(caseId, who.id, hidden ? 95 : 60) : [],
          recommendation: "COMMENT",
        }),
    reportedModel: `${who.id}-reported`,
    usage: {
      inputTokens: hidden ? 7777 : 10,
      outputTokens: 5,
      cacheCreationInputTokens: 2,
      cacheReadInputTokens: 1,
    },
    costUsd: hidden ? 77.7 : 0.1,
    wallTimeMs: hidden ? 777_000 : 1000,
    error: failed ? "not valid" : null,
  };
}

/** Says yes, and names the model after who it was asked about. */
const judge: Judge = {
  identity: { version: "1", model: "judge-model", promptHash: "sha256:j" },
  async ask(prompt) {
    return {
      decision: "yes",
      reportedModel: prompt.includes("zulu saw it")
        ? "zulu-judge"
        : "judge-reported",
      costUsd: 0.01,
    };
  },
};

export async function fixtureScores({
  reviewers = [OPEN, HIDDEN],
  groups,
  checkFile = null,
  purpose = FIXTURE.set.purpose,
}: {
  reviewers?: ScoredReviewer[];
  groups?: ScoreInput["groups"];
  checkFile?: CheckFile | null;
  purpose?: ScoreInput["set"]["purpose"];
} = {}) {
  const models = ["model-a", "model-b"];
  const records = reviewers.flatMap((who) =>
    FIXTURE.cases.flatMap((c) =>
      models.flatMap((model) =>
        [1, 2, 3].map((rep) => record(who, c.id, model, rep)),
      ),
    ),
  );
  const hash = FIXTURE.set.contentHash;
  return scoreRun({
    runId: RUN_ID,
    set: {
      id: FIXTURE.set.id,
      version: FIXTURE.set.version,
      purpose,
      hash,
      runHash: hash,
    },
    cases: FIXTURE.cases,
    reviewers,
    models,
    repetitions: 3,
    records,
    groups: groups ?? [{ name: "both", members: reviewers.map((r) => r.id) }],
    judge,
    cache: memoryCache(),
    diffOf: async () => "diff --git a/src/price.ts b/src/price.ts\n",
    checkFile,
  });
}

export const scoresOf = async (
  options?: Parameters<typeof fixtureScores>[0],
): Promise<Scores> => (await fixtureScores(options)).scores;
