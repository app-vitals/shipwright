/**
 * Compares two scored runs, reviewer by reviewer and model by model. No I/O and
 * no model call: everything comes from the two scores.
 *
 * The public comparison reads each run's `publishable` view alone, which the
 * scorer computed from the publishable reviewers' records, and shows only the
 * reviewers both runs hold there. Nothing of any other reviewer can be in it.
 *
 * Numbers are of all returned findings on all cases.
 */
import type { Row, Scores, View } from "./scoring.ts";

export interface Change {
  before: number | null;
  after: number | null;
  delta: number | null;
  /** `unknown` when neither run has two repetitions with a value. */
  noise: "within" | "outside" | "unknown";
}

export interface CaseChange {
  caseId: string;
  /** The repetitions that caught it, of `of`. */
  before: number;
  after: number;
  of: number;
}

export interface Entry {
  reviewer: string;
  model: string;
  promptVersions: [string, string];
  catchRate: Change;
  falseAlarmShare: Change;
  costUsdPerCase: Change;
  costComplete: [boolean, boolean];
  failedUnits: [number, number];
  /** Defect cases caught in more repetitions than before. */
  gained: CaseChange[];
  /** Defect cases caught in fewer. */
  lost: CaseChange[];
}

export interface Comparison {
  private: boolean;
  runIds: [string, string];
  set: { id: string; hash: string };
  cases: number;
  repetitions: number;
  models: string[];
  entries: Entry[];
  /** Reviewers of one run only; always empty in the public comparison. */
  unmatched: { runId: string; reviewer: string; promptVersion: string }[];
}

const list = (values: string[]) => [...values].sort().join(", ") || "none";

/** What makes the two views different tests; empty when they are one test. */
function differences(
  [a, b]: [Scores, Scores],
  [viewA, viewB]: [View, View],
): string[] {
  const found: string[] = [];
  const check = (name: string, before: string, after: string) => {
    if (before !== after) found.push(`${name} (${before} vs ${after})`);
  };
  check("set id", a.set.id, b.set.id);
  check("set hash", a.set.hash, b.set.hash);
  check("set hash when run", a.set.runHash, b.set.runHash);
  // A pilot, say, ran only some of the set.
  const cases = (view: View) => list(view.cases.map((c) => c.id));
  check("cases", cases(viewA), cases(viewB));
  const aliases = (view: View) => list(view.models.map((m) => m.alias));
  check("models", aliases(viewA), aliases(viewB));
  for (const { alias, reported } of viewA.models) {
    const other = viewB.models.find((m) => m.alias === alias);
    if (other)
      check(
        `models as reported for ${alias}`,
        list(reported),
        list(other.reported),
      );
  }
  check("repetitions", `${viewA.repetitions}`, `${viewB.repetitions}`);
  const judge = ({ judge }: Scores) =>
    `version ${judge.version}, ${judge.model}, prompt ${judge.promptHash}`;
  check("judge", judge(a), judge(b));
  return found;
}

/** Highest less lowest; null with fewer than two values. */
function spreadOf(values: (number | null)[]): number | null {
  const known = values.filter((v): v is number => v !== null);
  return known.length < 2 ? null : Math.max(...known) - Math.min(...known);
}

/** Smaller than the wider of the two runs' own spreads is noise. */
function change(
  before: number | null,
  after: number | null,
  ...repetitions: (number | null)[][]
): Change {
  const delta = before === null || after === null ? null : after - before;
  const spreads = repetitions.map(spreadOf).filter((s) => s !== null);
  const noise =
    delta === null || spreads.length === 0
      ? "unknown"
      : // The margin keeps rounding from turning "equal" into "smaller".
        Math.abs(delta) < Math.max(...spreads) - 1e-9
        ? "within"
        : "outside";
  return { before, after, delta, noise };
}

function rowOf(view: View, reviewer: string, model: string): Row {
  const row = view.rows.find(
    (r) =>
      !r.combined &&
      r.reviewer === reviewer &&
      r.model === model &&
      r.cut === "all" &&
      r.slice.by === "all",
  );
  if (!row) throw new Error(`the scores have no row of ${reviewer} ${model}`);
  return row;
}

function entryOf(
  reviewer: string,
  model: string,
  promptVersions: [string, string],
  a: Row,
  b: Row,
): Entry {
  const cases = b.consistency.flatMap(({ caseId, caughtIn, of }) => {
    const before = a.consistency.find((c) => c.caseId === caseId)?.caughtIn;
    return before === undefined
      ? []
      : [{ caseId, before, after: caughtIn, of }];
  });
  return {
    reviewer,
    model,
    promptVersions,
    catchRate: change(
      a.catchRate?.mean ?? null,
      b.catchRate?.mean ?? null,
      a.catchRate?.byRepetition ?? [],
      b.catchRate?.byRepetition ?? [],
    ),
    falseAlarmShare: change(
      a.clean?.falseAlarmShare ?? null,
      b.clean?.falseAlarmShare ?? null,
      a.perRepetition?.falseAlarmShare ?? [],
      b.perRepetition?.falseAlarmShare ?? [],
    ),
    costUsdPerCase: change(
      a.spend.costUsdPerCase,
      b.spend.costUsdPerCase,
      a.perRepetition?.costUsdPerCase ?? [],
      b.perRepetition?.costUsdPerCase ?? [],
    ),
    costComplete: [a.spend.complete, b.spend.complete],
    failedUnits: [a.failedUnits, b.failedUnits],
    gained: cases.filter((c) => c.after > c.before),
    lost: cases.filter((c) => c.after < c.before),
  };
}

/** Throws, naming what differs, when the runs are not one test. */
export function compareScores(
  a: Scores,
  b: Scores,
  options: { private: boolean },
): Comparison {
  const name = options.private ? "all" : "publishable";
  const viewA = a.views.find((v) => v.name === name);
  const viewB = b.views.find((v) => v.name === name);
  const nothingPublic =
    "no reviewer is publishable in both runs; for the private comparison add --private";
  if (!viewA || !viewB)
    throw new Error(options.private ? "a run has no scores" : nothingPublic);
  const differing = differences([a, b], [viewA, viewB]);
  if (differing.length > 0)
    throw new Error(
      `the runs cannot be compared, they differ in: ${differing.join("; ")}`,
    );

  const pairs = viewB.reviewers.flatMap((after) => {
    const before = viewA.reviewers.find((r) => r.id === after.id);
    return before ? [{ before, after }] : [];
  });
  if (pairs.length === 0)
    throw new Error(
      options.private ? "no reviewer is in both runs" : nothingPublic,
    );
  const shared = new Set(pairs.map((p) => p.after.id));
  const only = (runId: string, view: View) =>
    view.reviewers
      .filter((r) => !shared.has(r.id))
      .map((r) => ({
        runId,
        reviewer: r.id,
        promptVersion: r.promptVersion,
      }));
  const models = viewA.models.map((m) => m.alias);
  return {
    private: options.private,
    runIds: [a.runId, b.runId],
    set: { id: a.set.id, hash: a.set.hash },
    cases: viewA.cases.length,
    repetitions: viewA.repetitions,
    models,
    entries: pairs.flatMap(({ before, after }) =>
      models.map((model) =>
        entryOf(
          after.id,
          model,
          [before.promptVersion, after.promptVersion],
          rowOf(viewA, after.id, model),
          rowOf(viewB, after.id, model),
        ),
      ),
    ),
    // Publicly, a reviewer missing from one side may be a private one there.
    unmatched: options.private
      ? [...only(a.runId, viewA), ...only(b.runId, viewB)]
      : [],
  };
}

const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
const dollars = (value: number) => `$${value.toFixed(4)}`;
const signed = (delta: number, text: (size: number) => string) => {
  const rounded = Math.abs(delta) < 1e-9 ? 0 : delta;
  return `${rounded < 0 ? "-" : "+"}${text(Math.abs(rounded))}`;
};

const NOISE = {
  within: ", within run-to-run noise",
  outside: "",
  unknown: ", noise not judged",
};

function changeText(
  { before, after, delta, noise }: Change,
  value: (v: number) => string,
  difference: (size: number) => string,
): string {
  const shown = (v: number | null) => (v === null ? "n/a" : value(v));
  const values = `${shown(before)} -> ${shown(after)}`;
  return delta === null
    ? values
    : `${values} (${signed(delta, difference)})${NOISE[noise]}`;
}

const caseText = (cases: CaseChange[]) =>
  cases
    .map((c) => `${c.caseId} (${c.before} -> ${c.after} of ${c.of})`)
    .join(", ") || "none";

function entryLines(e: Entry): string[] {
  const [first, second] = e.promptVersions;
  const bound = e.costComplete.every(Boolean)
    ? ""
    : " (a lower bound: spend was not all reported)";
  const failed = e.failedUnits.some((n) => n > 0)
    ? [`  failed units: ${e.failedUnits.join(" -> ")}`]
    : [];
  return [
    "",
    `reviewer ${e.reviewer}, model ${e.model}`,
    `  prompt version: ${first} -> ${second}`,
    `  catch rate: ${changeText(e.catchRate, percent, (d) => `${(d * 100).toFixed(1)} points`)}`,
    `  false-alarm share: ${changeText(e.falseAlarmShare, percent, (d) => `${(d * 100).toFixed(1)} points`)}`,
    `  cost per case: ${changeText(e.costUsdPerCase, dollars, dollars)}${bound}`,
    `  cases gained: ${caseText(e.gained)}`,
    `  cases lost: ${caseText(e.lost)}`,
    ...failed,
  ];
}

export function formatComparison(c: Comparison): string {
  return [
    ...(c.private ? ["private, not for publication"] : []),
    `compare ${c.runIds[0]} -> ${c.runIds[1]}`,
    `set ${c.set.id} (${c.set.hash}), ${c.cases} cases, ${c.repetitions} repetition(s), models ${c.models.join(", ")}`,
    "all returned findings; costs are client estimates",
    ...c.entries.flatMap(entryLines),
    ...(c.unmatched.length > 0 ? [""] : []),
    ...c.unmatched.map(
      (u) =>
        `only in ${u.runId}: ${u.reviewer} (prompt version ${u.promptVersion})`,
    ),
  ].join("\n");
}
