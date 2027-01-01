/**
 * Scores a run from its records and the judge's answers. The only I/O is what is
 * passed in: the judge, its cache and the case diffs.
 *
 * An entrant is one reviewer, or a named group whose union is taken: a case is
 * caught when any member caught it, and findings and spend are summed, with no
 * merging of duplicate findings. The publishable view is scored from the
 * publishable reviewers' records alone, so nothing of the others is in it.
 */
import { type Agreement, agreement, type CheckFile } from "./check-file.ts";
import type { Case, Label, SetInfo } from "./format.ts";
import type { Judge, JudgeIdentity } from "./judge.ts";
import type { JudgeCache } from "./judge-cache.ts";
import {
  type Decision,
  type JudgedFinding,
  judgeRecords,
} from "./judge-findings.ts";
import { LINE_WINDOW, matchesLocation } from "./match.ts";
import type { UnitRecord, Usage } from "./record.ts";
import { MIN_CONFIDENCE } from "./reviewer-prompt.ts";

export interface ScoredReviewer {
  id: string;
  type: string;
  promptVersion: string;
  /** Empty when it claims none. */
  areas: string[];
  publishable: boolean;
}

export interface Group {
  name: string;
  members: string[];
}

export interface ScoreInput {
  runId: string;
  set: {
    id: string;
    version: string;
    purpose: SetInfo["purpose"];
    /** Of the set as scored. */
    hash: string;
    /** Of the set as run: it differs after a label fix. */
    runHash: string;
  };
  /** The run's cases, with the labels to score against. */
  cases: Case[];
  reviewers: ScoredReviewer[];
  models: string[];
  repetitions: number;
  /** One for every unit of the run. */
  records: UnitRecord[];
  groups: Group[];
  judge: Judge;
  cache: JudgeCache;
  diffOf: (testCase: Case) => Promise<string>;
  checkFile: CheckFile | null;
}

/** Over the repetitions. */
interface Spread {
  mean: number;
  min: number;
  max: number;
}

export type Rate = Spread & { byRepetition: number[] };

export interface Row {
  /** A reviewer's id, or a group's name. */
  reviewer: string;
  members: string[];
  combined: boolean;
  model: string;
  /** All returned findings, or those at or above the confidence floor. */
  cut: "all" | "confidence-floor";
  /** `value` is a category, an area, or `inside` or `outside`. */
  slice: {
    by: "all" | "category" | "area" | "claimed-areas";
    value: string | null;
  };
  defectCases: number;
  catchRate: Rate | null;
  /** Location alone, whatever the judge said: every catch is also here. */
  pointedRate: Rate | null;
  consistency: { caseId: string; caughtIn: number; of: number }[];
  catchesAlone:
    | (Spread & {
        byRepetition: { repetition: number; cases: string[] }[];
      })
    | null;
  /** Findings on the slice's defect cases that caught no label. */
  unmatchedFindings: number;
  /** Null for a slice by label, since a clean case has none. */
  clean: {
    cases: number;
    /** Case repetitions with at least one answer. */
    answeredUnits: number;
    findings: number;
    findingsPerCase: number | null;
    falseAlarms: number;
    falseAlarmShare: number | null;
  } | null;
  /** Per run of a case. Client estimates; a lower bound when not complete. */
  spend: {
    tokensPerCase: Usage | null;
    costUsdPerCase: number | null;
    wallTimeMsPerCase: number | null;
    complete: boolean;
  };
  costPerCatch: number | null;
  failedUnits: number;
  /** What a comparison judges run-to-run noise by; catch rate has its own. */
  perRepetition?: {
    costUsdPerCase: (number | null)[];
    /** Null for a repetition that raised nothing on a clean case. */
    falseAlarmShare: (number | null)[];
  };
}

export interface View {
  name: "all" | "publishable";
  judgeCheck: Agreement;
  /** The exact models the judge reported for this view's decisions. */
  judgeReportedModels: string[];
  repetitions: number;
  cases: { id: string; kind: Case["kind"] }[];
  reviewers: (ScoredReviewer & { promptLabels: string[] })[];
  models: { alias: string; reported: string[] }[];
  toolVersions: { harness: string[]; plugin: string[]; client: string[] };
  failedUnits: Pick<
    UnitRecord,
    "caseId" | "reviewerId" | "model" | "repetition"
  >[];
  rows: Row[];
}

export interface Scores {
  schemaVersion: 1;
  runId: string;
  /** From the run id; null when it does not start with a time. */
  runDate: string | null;
  set: ScoreInput["set"];
  judge: JudgeIdentity & { reportedModels: string[] };
  confidenceFloor: number;
  lineWindow: number;
  /** `all`, then `publishable` when any reviewer is. */
  views: View[];
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
const unique = (values: (string | null | undefined)[]) =>
  [...new Set(values.filter((v): v is string => typeof v === "string"))].sort();

const spread = (values: number[]): Spread => ({
  mean: sum(values) / values.length,
  min: Math.min(...values),
  max: Math.max(...values),
});

/** The cases a slice covers and, of each defect case, the labels it covers. */
interface Slice {
  slice: Row["slice"];
  cases: Case[];
  labels: Map<string, number[]>;
}

function sliceOf(
  slice: Row["slice"],
  cases: Case[],
  keep: (label: Label) => boolean,
): Slice {
  const labels = new Map(
    cases.map((c) => [
      c.id,
      (c.labels ?? []).flatMap((label, i) => (keep(label) ? [i] : [])),
    ]),
  );
  // By label, only the defect cases that hold one; else every case.
  const covered =
    slice.by === "all"
      ? cases
      : cases.filter((c) => (labels.get(c.id)?.length ?? 0) > 0);
  return { slice, cases: covered, labels };
}

interface Entrant {
  reviewer: string;
  members: string[];
  combined: boolean;
  /** Of a single reviewer only. */
  claimed: string[];
}

function slicesFor(cases: Case[], claimed: string[]): Slice[] {
  const labels = cases.flatMap((c) => c.labels ?? []);
  const slices = [
    sliceOf({ by: "all", value: null }, cases, () => true),
    ...unique(labels.map((l) => l.category)).map((value) =>
      sliceOf({ by: "category", value }, cases, (l) => l.category === value),
    ),
    ...unique(labels.flatMap((l) => l.areas)).map((value) =>
      sliceOf({ by: "area", value }, cases, (l) => l.areas.includes(value)),
    ),
  ];
  if (claimed.length === 0) return slices;
  const inside = (l: Label) => l.areas.some((a) => claimed.includes(a));
  return [
    ...slices,
    sliceOf({ by: "claimed-areas", value: "inside" }, cases, inside),
    sliceOf(
      { by: "claimed-areas", value: "outside" },
      cases,
      (l) => !inside(l),
    ),
  ];
}

function spendOf(units: UnitRecord[], caseRuns: number): Row["spend"] {
  const per = (values: number[]) =>
    values.length === 0 || caseRuns === 0 ? null : sum(values) / caseRuns;
  const usages = units.flatMap((u) => (u.usage ? [u.usage] : []));
  const tokens = (key: keyof Usage) => per(usages.map((u) => u[key]));
  return {
    tokensPerCase:
      usages.length === 0
        ? null
        : {
            inputTokens: tokens("inputTokens") as number,
            outputTokens: tokens("outputTokens") as number,
            cacheCreationInputTokens: tokens(
              "cacheCreationInputTokens",
            ) as number,
            cacheReadInputTokens: tokens("cacheReadInputTokens") as number,
          },
    costUsdPerCase: per(
      units.flatMap((u) => (u.costUsd === null ? [] : [u.costUsd])),
    ),
    wallTimeMsPerCase: per(units.map((u) => u.wallTimeMs)),
    complete: units.every((u) => u.spendComplete),
  };
}

interface Scored {
  findings: JudgedFinding[];
  records: UnitRecord[];
  /** Every reviewer of the view. */
  reviewerIds: string[];
  repetitions: number;
}

const shareOf = (part: number, whole: number) =>
  whole === 0 ? null : part / whole;

function rowOf(
  { findings, records, reviewerIds, repetitions }: Scored,
  entrant: Entrant,
  model: string,
  cut: Row["cut"],
  { slice, cases, labels }: Slice,
): Row {
  const members = new Set(entrant.members);
  const others = new Set(reviewerIds.filter((id) => !members.has(id)));
  const reps = Array.from({ length: repetitions }, (_, i) => i + 1);
  const shown = findings.filter(
    (f) =>
      f.model === model && (cut === "all" || f.confidence >= MIN_CONFIDENCE),
  );
  const at = (c: Case, rep: number, ids: Set<string>) =>
    shown.filter(
      (f) => f.caseId === c.id && f.repetition === rep && ids.has(f.reviewerId),
    );
  const caught = (c: Case, rep: number, ids: Set<string>) =>
    at(c, rep, ids).some((f) =>
      f.caughtLabels.some((i) => labels.get(c.id)?.includes(i)),
    );
  const pointed = (c: Case, rep: number) =>
    at(c, rep, members).some((f) =>
      labels.get(c.id)?.some((i) => {
        const label = c.labels?.[i];
        return label !== undefined && matchesLocation(f, label);
      }),
    );

  const defects = cases.filter((c) => c.kind === "defect");
  const rate = (hit: (c: Case, rep: number) => boolean): Rate | null => {
    if (defects.length === 0) return null;
    const byRepetition = reps.map(
      (rep) => defects.filter((c) => hit(c, rep)).length / defects.length,
    );
    return { ...spread(byRepetition), byRepetition };
  };
  const alone = reps.map((repetition) => ({
    repetition,
    cases: defects
      .filter(
        (c) => caught(c, repetition, members) && !caught(c, repetition, others),
      )
      .map((c) => c.id),
  }));
  const consistency = defects.map((c) => ({
    caseId: c.id,
    caughtIn: reps.filter((rep) => caught(c, rep, members)).length,
    of: repetitions,
  }));

  const ids = new Set(cases.map((c) => c.id));
  const units = records.filter(
    (r) => members.has(r.reviewerId) && r.model === model && ids.has(r.caseId),
  );
  const spend = spendOf(units, cases.length * repetitions);
  const catches = sum(consistency.map((c) => c.caughtIn));

  let clean: Row["clean"] = null;
  if (slice.by === "all") {
    const cleanCases = cases.filter((c) => c.kind === "clean");
    const raised = cleanCases.flatMap((c) =>
      reps.flatMap((rep) => at(c, rep, members)),
    );
    // A failed unit said nothing, which is not the same as saying nothing wrong.
    const answeredUnits = new Set(
      units
        .filter(
          (u) => u.status === "ok" && cleanCases.some((c) => c.id === u.caseId),
        )
        .map((u) => `${u.caseId} ${u.repetition}`),
    ).size;
    const falseAlarms = raised.filter((f) => f.falseAlarm === true).length;
    clean = {
      cases: cleanCases.length,
      answeredUnits,
      findings: raised.length,
      findingsPerCase:
        answeredUnits === 0 ? null : raised.length / answeredUnits,
      falseAlarms,
      falseAlarmShare: shareOf(falseAlarms, raised.length),
    };
  }

  return {
    reviewer: entrant.reviewer,
    members: entrant.members,
    combined: entrant.combined,
    model,
    cut,
    slice,
    defectCases: defects.length,
    catchRate: rate((c, rep) => caught(c, rep, members)),
    pointedRate: rate(pointed),
    consistency,
    catchesAlone:
      defects.length === 0
        ? null
        : {
            ...spread(alone.map((a) => a.cases.length)),
            byRepetition: alone,
          },
    unmatchedFindings: sum(
      defects.flatMap((c) =>
        reps.map(
          (rep) =>
            at(c, rep, members).filter((f) => f.caughtLabels.length === 0)
              .length,
        ),
      ),
    ),
    clean,
    spend,
    costPerCatch:
      spend.costUsdPerCase === null || catches === 0
        ? null
        : (spend.costUsdPerCase * cases.length * repetitions) / catches,
    failedUnits: units.filter((u) => u.status === "failed").length,
    perRepetition: {
      costUsdPerCase: reps.map(
        (rep) =>
          spendOf(
            units.filter((u) => u.repetition === rep),
            cases.length,
          ).costUsdPerCase,
      ),
      falseAlarmShare: reps.map((rep) => {
        const raised = cases
          .filter((c) => c.kind === "clean")
          .flatMap((c) => at(c, rep, members));
        return shareOf(
          raised.filter((f) => f.falseAlarm === true).length,
          raised.length,
        );
      }),
    },
  };
}

/** One view of the reviewers given, from their records and no others. */
async function scoreView(
  name: View["name"],
  input: ScoreInput,
  reviewers: ScoredReviewer[],
) {
  const ids = reviewers.map((r) => r.id);
  const records = input.records.filter((r) => ids.includes(r.reviewerId));
  const judged = await judgeRecords({ ...input, records });
  const entrants: Entrant[] = [
    ...reviewers.map((r) => ({
      reviewer: r.id,
      members: [r.id],
      combined: false,
      claimed: r.areas,
    })),
    ...input.groups.flatMap((group) => {
      const members = group.members.filter((id) => ids.includes(id));
      return members.length === 0
        ? []
        : [{ reviewer: group.name, members, combined: true, claimed: [] }];
    }),
  ];
  const scored = {
    findings: judged.findings,
    records,
    reviewerIds: ids,
    repetitions: input.repetitions,
  };
  const view: View = {
    name,
    judgeCheck: agreement(input.checkFile, judged.decisions),
    judgeReportedModels: judged.reportedModels,
    repetitions: input.repetitions,
    cases: input.cases.map(({ id, kind }) => ({ id, kind })),
    reviewers: reviewers.map((r) => ({
      ...r,
      promptLabels: unique(
        records.filter((u) => u.reviewerId === r.id).map((u) => u.promptLabel),
      ),
    })),
    models: input.models.map((alias) => ({
      alias,
      reported: unique(
        records.filter((r) => r.model === alias).map((r) => r.reportedModel),
      ),
    })),
    toolVersions: {
      harness: unique(records.map((r) => r.versions.harness)),
      plugin: unique(records.map((r) => r.versions.plugin)),
      client: unique(records.map((r) => r.versions.client)),
    },
    failedUnits: records
      .filter((r) => r.status === "failed")
      .map(({ caseId, reviewerId, model, repetition }) => ({
        caseId,
        reviewerId,
        model,
        repetition,
      })),
    rows: entrants.flatMap((entrant) => {
      const slices = slicesFor(input.cases, entrant.claimed);
      return input.models.flatMap((model) =>
        (["all", "confidence-floor"] as const).flatMap((cut) =>
          slices.map((slice) => rowOf(scored, entrant, model, cut, slice)),
        ),
      );
    }),
  };
  return { view, judged };
}

export const runDate = (runId: string) => {
  const found = runId.match(/^(\d{4})(\d{2})(\d{2})T\d{6}Z-/);
  return found ? `${found[1]}-${found[2]}-${found[3]}` : null;
};

/** The scores, and the judge's decisions behind them for a person to check. */
export async function scoreRun(
  input: ScoreInput,
): Promise<{ scores: Scores; decisions: Decision[] }> {
  // The views share their cases, so each diff is made once.
  const diffs = new Map<string, Promise<string>>();
  const shared: ScoreInput = {
    ...input,
    diffOf: (testCase) => {
      const diff = diffs.get(testCase.id) ?? input.diffOf(testCase);
      diffs.set(testCase.id, diff);
      return diff;
    },
  };
  const all = await scoreView("all", shared, input.reviewers);
  const publishable = input.reviewers.filter((r) => r.publishable);
  const views = [all.view];
  if (publishable.length > 0)
    views.push((await scoreView("publishable", shared, publishable)).view);
  return {
    scores: {
      schemaVersion: 1,
      runId: input.runId,
      runDate: runDate(input.runId),
      set: input.set,
      judge: {
        ...all.judged.judge,
        reportedModels: all.judged.reportedModels,
      },
      confidenceFloor: MIN_CONFIDENCE,
      lineWindow: LINE_WINDOW,
      views,
    },
    decisions: all.judged.decisions,
  };
}
