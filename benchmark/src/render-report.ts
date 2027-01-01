/**
 * A report from a run's scores, and its Markdown. Pure: no I/O.
 *
 * The public form is built from the scores' `publishable` view, which was scored
 * from the publishable reviewers' records alone, so no number in it depends on
 * another reviewer. The one thing read from the full view is which combined rows
 * had a member the public form does not hold: those are left out.
 */
import type { Rate, Row, Scores, View } from "./scoring.ts";

export type Form = "public" | "private";

const PRIVATE_NOTICE = "private, not for publication";
const CAUTION =
  "Caution: this set is a proof of concept and is probably in the models' training data, so a catch may be recall and not review skill.";
const COST_NOTE =
  "Costs are the model client's estimates, not a bill. A cost marked `at least` is a lower bound.";
/** With fewer defect cases than this in its areas, a reviewer is not judged. */
export const MIN_AREA_CASES = 5;

type Range = Pick<Rate, "mean" | "min" | "max">;

/** One row of a summary table, its numbers rounded as they are printed. */
export interface SummaryRow
  extends Pick<Row, "reviewer" | "members" | "combined" | "model" | "cut"> {
  catchRate: Range | null;
  catchesAlone: Range | null;
  findingsPerCleanCase: number | null;
  falseAlarmShare: number | null;
  costUsdPerCase: number | null;
  costPerCatch: number | null;
  spendComplete: boolean;
}

export interface Report
  extends Pick<
    View,
    | "repetitions"
    | "cases"
    | "reviewers"
    | "models"
    | "toolVersions"
    | "failedUnits"
    | "rows"
  > {
  schemaVersion: 1;
  form: Form;
  /** Of the private form only. */
  notice?: string;
  caution: string | null;
  costNote: string;
  runId: string;
  runDate: string | null;
  set: Scores["set"];
  judge: Scores["judge"];
  /** The counts are of the private form only. */
  judgeCheck: View["judgeCheck"] | { checked: boolean };
  confidenceFloor: number;
  lineWindow: number;
  tooFewCases: { reviewer: string; areas: string[]; defectCases: number }[];
  summary: SummaryRow[];
}

const round = (value: number | null) =>
  value === null ? null : Number(value.toPrecision(4));

const range = (value: Range | null): Range | null =>
  value && {
    mean: round(value.mean) as number,
    min: round(value.min) as number,
    max: round(value.max) as number,
  };

const summaryRow = (row: Row): SummaryRow => ({
  reviewer: row.reviewer,
  members: row.members,
  combined: row.combined,
  model: row.model,
  cut: row.cut,
  catchRate: range(row.catchRate),
  catchesAlone: range(row.catchesAlone),
  findingsPerCleanCase: round(row.clean?.findingsPerCase ?? null),
  falseAlarmShare: round(row.clean?.falseAlarmShare ?? null),
  costUsdPerCase: round(row.spend.costUsdPerCase),
  costPerCatch: round(row.costPerCatch),
  spendComplete: row.spend.complete,
});

/** The view's rows; in the public form, without a group it holds only part of. */
function rowsOf(scores: Scores, view: View): Row[] {
  if (view.name === "all") return view.rows;
  const full = new Map(
    scores.views
      .find((v) => v.name === "all")
      ?.rows.map((r) => [r.reviewer, r.members.length]),
  );
  return view.rows.filter(
    (r) => !r.combined || full.get(r.reviewer) === r.members.length,
  );
}

/** Null for the public form of scores with no publishable reviewer. */
export function buildReport(scores: Scores, form: Form): Report | null {
  const name = form === "public" ? "publishable" : "all";
  const view = scores.views.find((v) => v.name === name);
  if (!view) return null;
  const rows = rowsOf(scores, view);
  const { version, model, promptHash } = scores.judge;
  return {
    schemaVersion: 1,
    form,
    ...(form === "private" && { notice: PRIVATE_NOTICE }),
    caution: scores.set.purpose === "proof-of-concept" ? CAUTION : null,
    costNote: COST_NOTE,
    runId: scores.runId,
    runDate: scores.runDate,
    set: scores.set,
    // The view's own: the scores' list is over every reviewer's decisions.
    judge: {
      version,
      model,
      promptHash,
      reportedModels: view.judgeReportedModels,
    },
    // The sample was drawn over every reviewer's decisions, so how much of it
    // is this view's own depends on who else ran.
    judgeCheck:
      form === "public"
        ? { checked: view.judgeCheck.checked }
        : view.judgeCheck,
    confidenceFloor: scores.confidenceFloor,
    lineWindow: scores.lineWindow,
    repetitions: view.repetitions,
    reviewers: view.reviewers,
    models: view.models,
    toolVersions: view.toolVersions,
    cases: view.cases,
    failedUnits: view.failedUnits,
    tooFewCases: view.reviewers.flatMap((reviewer) => {
      // A set's labels decide the count, so any of the reviewer's rows has it.
      const inside = rows.find(
        (r) =>
          r.reviewer === reviewer.id &&
          r.slice.by === "claimed-areas" &&
          r.slice.value === "inside",
      );
      return inside && inside.defectCases < MIN_AREA_CASES
        ? [
            {
              reviewer: reviewer.id,
              areas: reviewer.areas,
              defectCases: inside.defectCases,
            },
          ]
        : [];
    }),
    summary: rows.filter((r) => r.slice.by === "all").map(summaryRow),
    rows,
  };
}

/** A string from a run or a set, made safe to put in a line or a table cell. */
const text = (value: string) =>
  value.replace(/\s*[\r\n]+\s*/g, " ").replace(/[\\`*_[\]<>|]/g, "\\$&");

const list = (values: string[]) =>
  values.length === 0 ? "none" : values.map(text).join(", ");

const number = (value: number | null) =>
  value === null ? "n/a" : String(round(value));

const spreadText = (value: Range | null) =>
  value === null
    ? "n/a"
    : `${number(value.mean)} (${number(value.min)} to ${number(value.max)})`;

const cost = (value: number | null, complete: boolean) =>
  value !== null && !complete ? `${number(value)} (at least)` : number(value);

const tableOf = (head: string[], body: string[][]) => [
  `| ${head.join(" | ")} |`,
  `|${head.map(() => "---").join("|")}|`,
  ...body.map((cells) => `| ${cells.join(" | ")} |`),
];

const nameOf = (row: Pick<Row, "reviewer" | "members" | "combined">) =>
  row.combined
    ? `${text(row.reviewer)} (combined: ${list(row.members)})`
    : text(row.reviewer);

const plural = (count: number, noun: string) =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

function judgeCheckLine(check: Report["judgeCheck"]): string {
  if (!check.checked) return "- Judge check: the judge is unchecked";
  return "agreed" in check
    ? `- Judge check: a person agreed with ${check.agreed} of ${check.sample} sampled decisions (${number(check.rate)})`
    : "- Judge check: a person checked a sample of its decisions";
}

function whatWasRun(report: Report): string[] {
  const { set, judge, judgeCheck, toolVersions } = report;
  const defects = report.cases.filter((c) => c.kind === "defect").length;
  return [
    "## What was run",
    "",
    `- Run: ${text(report.runId)}, date ${text(report.runDate ?? "unknown")}`,
    `- Set: ${text(set.id)}, version ${text(set.version)}, purpose ${set.purpose}`,
    `- Set hash: ${text(set.hash)}`,
    ...(set.runHash === set.hash
      ? []
      : [
          `- The set changed since the run, which had ${text(set.runHash)}: scored as it is now`,
        ]),
    `- Cases: ${plural(defects, "defect case")}, ${plural(report.cases.length - defects, "clean case")}`,
    `- Repetitions: ${report.repetitions}`,
    `- Judge: ${text(judge.model)}, version ${text(judge.version)}, prompt ${text(judge.promptHash)}, reported as ${list(judge.reportedModels)}`,
    judgeCheckLine(judgeCheck),
    `- Matching: same file, within ${report.lineWindow} lines of a label`,
    `- Harness versions: ${list(toolVersions.harness)}`,
    `- Plugin versions: ${list(toolVersions.plugin)}`,
    `- Client versions: ${list(toolVersions.client)}`,
    "",
    ...tableOf(
      ["Reviewer", "Type", "Claimed areas", "Prompt version", "Prompt labels"],
      report.reviewers.map((r) => [
        text(r.id),
        text(r.type),
        list(r.areas),
        text(r.promptVersion),
        list(r.promptLabels),
      ]),
    ),
    "",
    ...tableOf(
      ["Model", "Reported as"],
      report.models.map((m) => [text(m.alias), list(m.reported)]),
    ),
    "",
    "## Failed units",
    "",
    ...(report.failedUnits.length === 0
      ? ["None."]
      : tableOf(
          ["Case", "Reviewer", "Model", "Repetition"],
          report.failedUnits.map((u) => [
            text(u.caseId),
            text(u.reviewerId),
            text(u.model),
            String(u.repetition),
          ]),
        )),
  ];
}

function summaryTable(report: Report, cut: Row["cut"]): string[] {
  return tableOf(
    [
      "Reviewer",
      "Model",
      "Catch rate",
      "Catches alone",
      "Findings per clean case",
      "False-alarm share",
      "Cost per case (USD)",
      "Cost per catch (USD)",
    ],
    report.summary
      .filter((r) => r.cut === cut)
      .map((r) => [
        nameOf(r),
        text(r.model),
        spreadText(r.catchRate),
        spreadText(r.catchesAlone),
        number(r.findingsPerCleanCase),
        number(r.falseAlarmShare),
        cost(r.costUsdPerCase, r.spendComplete),
        cost(r.costPerCatch, r.spendComplete),
      ]),
  );
}

/** The row of the same reviewer, model and slice at the confidence floor. */
function floorRows(rows: Row[]) {
  const key = (r: Row) =>
    JSON.stringify([r.reviewer, r.model, r.slice.by, r.slice.value]);
  const floor = new Map(
    rows.filter((r) => r.cut === "confidence-floor").map((r) => [key(r), r]),
  );
  return (row: Row) => floor.get(key(row));
}

function breakdownTable(report: Report): string[] {
  const atFloor = floorRows(report.rows);
  return tableOf(
    [
      "Reviewer",
      "Model",
      "By",
      "Value",
      "Defect cases",
      "Catch rate",
      "Pointed at the right place",
      "Catches alone",
      "Catch rate at the floor",
    ],
    report.rows
      .filter((r) => r.cut === "all" && r.slice.by !== "all")
      .map((r) => [
        nameOf(r),
        text(r.model),
        r.slice.by,
        text(r.slice.value ?? ""),
        String(r.defectCases),
        spreadText(r.catchRate),
        spreadText(r.pointedRate),
        spreadText(r.catchesAlone),
        spreadText(atFloor(r)?.catchRate ?? null),
      ]),
  );
}

function caseTable(report: Report): string[] {
  const singles = report.rows.filter(
    (r) => !r.combined && r.slice.by === "all",
  );
  const caughtBy = (caseId: string, model: string, cut: Row["cut"]) => {
    const found = singles
      .filter((r) => r.model === model && r.cut === cut)
      .flatMap((r) =>
        r.consistency
          .filter((c) => c.caseId === caseId && c.caughtIn > 0)
          .map((c) => `${text(r.reviewer)} ${c.caughtIn} of ${c.of}`),
      );
    return found.length === 0 ? "none" : found.join(", ");
  };
  return tableOf(
    ["Case", "Model", "Caught by", "Caught at the floor by"],
    report.cases
      .filter((c) => c.kind === "defect")
      .flatMap(({ id }) =>
        report.models.map(({ alias }) => [
          text(id),
          text(alias),
          caughtBy(id, alias, "all"),
          caughtBy(id, alias, "confidence-floor"),
        ]),
      ),
  );
}

function spendTable(report: Report): string[] {
  return tableOf(
    [
      "Reviewer",
      "Model",
      "Input tokens",
      "Output tokens",
      "Cache write tokens",
      "Cache read tokens",
      "Seconds per case",
      "Unmatched findings",
      "Findings on clean cases",
      "False alarms",
      "Failed units",
    ],
    report.rows
      .filter((r) => r.cut === "all" && r.slice.by === "all")
      .map((r) => {
        const { tokensPerCase: tokens, wallTimeMsPerCase: time } = r.spend;
        return [
          nameOf(r),
          text(r.model),
          number(tokens?.inputTokens ?? null),
          number(tokens?.outputTokens ?? null),
          number(tokens?.cacheCreationInputTokens ?? null),
          number(tokens?.cacheReadInputTokens ?? null),
          number(time === null ? null : time / 1000),
          String(r.unmatchedFindings),
          String(r.clean?.findings ?? 0),
          String(r.clean?.falseAlarms ?? 0),
          String(r.failedUnits),
        ];
      }),
  );
}

function claimedAreas(report: Report): string[] {
  if (report.tooFewCases.length === 0) return [];
  return [
    "## Claimed areas",
    "",
    ...report.tooFewCases.map(
      (r) =>
        `- ${text(r.reviewer)} claims ${list(r.areas)}: ${plural(r.defectCases, "defect case")} there, fewer than ${MIN_AREA_CASES}, too few to judge it on them.`,
    ),
    "",
  ];
}

export function renderMarkdown(report: Report): string {
  return [
    ...(report.notice ? [report.notice, ""] : []),
    "# Review benchmark report",
    "",
    ...(report.caution ? [`> ${report.caution}`, ""] : []),
    report.costNote,
    "",
    ...whatWasRun(report),
    "",
    ...claimedAreas(report),
    "## Summary",
    "",
    "All findings. Rates are the mean of the repetitions (lowest to highest).",
    "",
    ...summaryTable(report, "all"),
    "",
    `## Summary at confidence ${report.confidenceFloor} and above`,
    "",
    ...summaryTable(report, "confidence-floor"),
    "",
    "## By category and area",
    "",
    ...breakdownTable(report),
    "",
    "## By case",
    "",
    "In how many repetitions each reviewer caught each defect case.",
    "",
    ...caseTable(report),
    "",
    "## Tokens, time and findings",
    "",
    "Tokens and time are per run of a case.",
    "",
    ...spendTable(report),
    "",
    "The answers behind these numbers are the run's records, one `{case}_{reviewer}_{model}_{repetition}.json` file each. The scoring rule is in docs/review-benchmark.md.",
    "",
  ].join("\n");
}
