/**
 * The options benchmark:plan and benchmark:run share, and the matrix they name:
 * the set, the reviewers and the models, all loaded and checked before any unit
 * can run.
 */
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { ClientRunner } from "./client-command.ts";
import type { Case, SetInfo } from "./format.ts";
import { type Matrix, pilotMatrix } from "./matrix.ts";
import { NAME } from "./record.ts";
import { DEFAULT_RESULTS_DIR } from "./results-dir.ts";
import {
  loadReviewers,
  type Reviewer,
  type ReviewerFiles,
} from "./reviewers.ts";
import { loadSet, SETS_DIR } from "./set-loader.ts";

export const DEFAULT_MAX_UNITS = 100;
export const DEFAULT_MAX_BUDGET_USD = 2;
export const DEFAULT_REPETITIONS = 3;
export const DEFAULT_MODEL = "sonnet";
export const REPOSITORY_ROOT = resolve(import.meta.dir, "../..");

export const MATRIX_USAGE = `{set-id} [options]
  --sets-dir DIR        where the set is read (benchmark/sets)
  --reviewers A,B       reviewer ids (every registered reviewer)
  --models A,B          model aliases (${DEFAULT_MODEL})
  --reps N              repetitions (${DEFAULT_REPETITIONS})
  --max-units N         refuse to run more units than this (${DEFAULT_MAX_UNITS})
  --max-budget-usd X    spend cap of one unit, its retry included (${DEFAULT_MAX_BUDGET_USD})
  --pilot               one repetition of each reviewer and model on one case
  --results-dir DIR     where runs are written (${DEFAULT_RESULTS_DIR})
  --resume RUN-ID       finish the missing units of a run
  --prompt-label TEXT   your own name for the reviewers' version`;

/** What the commands take from their surroundings, so that tests can give it. */
export interface CommandDeps {
  env?: Record<string, string | undefined>;
  reviewerFiles?: ReviewerFiles;
  /** Absolute path of the model client; found on PATH when absent. */
  claudePath?: string;
  runClient?: ClientRunner;
  /** As in repoLocation; the environment's when absent. */
  overrides?: string;
  /** Where each unit's folder is made. */
  parentDir?: string;
  out?: (line: string) => void;
  err?: (line: string) => void;
}

export interface MatrixOptions {
  setId: string;
  setsDir: string;
  reviewerIds: string[] | undefined;
  models: string[];
  repetitions: number;
  maxUnits: number;
  maxBudgetUsd: number;
  pilot: boolean;
  resultsDir: string;
  resume: string | undefined;
  promptLabel: string | undefined;
}

/** A comma-separated list of distinct names, or undefined. */
function names(text: string): string[] | undefined {
  const list = text.split(",");
  const valid =
    list.every((name) => NAME.test(name)) && new Set(list).size === list.length;
  return valid ? list : undefined;
}

const whole = (text: string) =>
  /^[1-9]\d{0,5}$/.test(text) ? Number(text) : undefined;

/** Undefined when the arguments are not a valid use. */
export function parseMatrixOptions(args: string[]): MatrixOptions | undefined {
  const option = { type: "string" } as const;
  let parsed: ReturnType<typeof parse>;
  const parse = () =>
    parseArgs({
      args,
      allowPositionals: true,
      options: {
        "sets-dir": option,
        reviewers: option,
        models: option,
        reps: option,
        "max-units": option,
        "max-budget-usd": option,
        pilot: { type: "boolean" },
        "results-dir": option,
        resume: option,
        "prompt-label": option,
      },
    });
  try {
    parsed = parse();
  } catch {
    return undefined;
  }
  const { values, positionals } = parsed;
  const [setId, ...extra] = positionals;
  const setsDir = values["sets-dir"] ?? SETS_DIR;
  const resultsDir = values["results-dir"];
  const reviewerIds =
    values.reviewers === undefined ? undefined : names(values.reviewers);
  const models = names(values.models ?? DEFAULT_MODEL);
  const repetitions = whole(values.reps ?? String(DEFAULT_REPETITIONS));
  const maxUnits = whole(values["max-units"] ?? String(DEFAULT_MAX_UNITS));
  const maxBudgetUsd = Number(
    values["max-budget-usd"] ?? DEFAULT_MAX_BUDGET_USD,
  );
  const { resume, "prompt-label": promptLabel } = values;
  if (
    setId === undefined ||
    extra.length > 0 ||
    setsDir === "" ||
    resultsDir === "" ||
    (values.reviewers !== undefined && !reviewerIds) ||
    !models ||
    !repetitions ||
    !maxUnits ||
    !(Number.isFinite(maxBudgetUsd) && maxBudgetUsd > 0) ||
    (resume !== undefined && !NAME.test(resume))
  )
    return undefined;
  return {
    setId,
    setsDir,
    reviewerIds,
    models,
    repetitions,
    maxUnits,
    maxBudgetUsd,
    pilot: values.pilot ?? false,
    // One absolute path, so that what is checked is what is written.
    resultsDir: resultsDir
      ? resolve(resultsDir)
      : resolve(REPOSITORY_ROOT, DEFAULT_RESULTS_DIR),
    resume,
    promptLabel,
  };
}

export interface LoadedMatrix {
  set: SetInfo;
  cases: Case[];
  reviewers: Reviewer[];
  /** Everything asked for. */
  full: Matrix;
  /** What a run would do: the full matrix, or the pilot's sample of it. */
  matrix: Matrix;
}

/** Throws with what is wrong with the set or a reviewer. */
export function loadMatrix(
  options: MatrixOptions,
  reviewerFiles?: ReviewerFiles,
): LoadedMatrix {
  const violations = (
    list: { file: string; field: string; message: string }[],
  ) =>
    new Error(
      list.map((v) => `${v.file}: ${v.field}: ${v.message}`).join("\n"),
    );
  const loaded = loadSet(options.setId, options.setsDir);
  if (!loaded.ok) throw violations(loaded.violations);
  const registry = loadReviewers(reviewerFiles);
  if (!registry.ok) throw violations(registry.violations);

  const reviewers = options.reviewerIds
    ? options.reviewerIds.map((id) => {
        const reviewer = registry.reviewers.find((r) => r.id === id);
        if (!reviewer) throw new Error(`there is no reviewer ${id}`);
        return reviewer;
      })
    : registry.reviewers;
  const full: Matrix = {
    caseIds: loaded.cases.map((c) => c.id),
    reviewerIds: reviewers.map((r) => r.id),
    models: options.models,
    repetitions: options.repetitions,
  };
  return {
    set: loaded.set,
    cases: loaded.cases,
    reviewers,
    full,
    matrix: options.pilot ? pilotMatrix(full) : full,
  };
}
