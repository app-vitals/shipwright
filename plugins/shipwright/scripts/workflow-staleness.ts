/**
 * plugins/shipwright/scripts/workflow-staleness.ts
 *
 * The one home of the stale scan workflow rule behind
 * `posture-image-scan-stale`, `posture-cve-scan-stale` and
 * `posture-sast-scan-stale`. A workflow is stale when its latest completed run
 * failed, or it has no success within 3 days (a daily schedule) or 14 days
 * (anything else).
 *
 * "Daily" means the `on.schedule` cron entries together fire on every day of
 * every month, so hourly schedules count. Weekday-only, weekly, monthly and
 * every-other-day schedules do not: a 3-day window would flag them while they
 * are healthy (a Friday run is 3 days old before Monday's run starts).
 *
 * CLI:
 *   --workflow PATH --runs FILE [--runs FILE ...]
 *     Each FILE is `gh run list --json createdAt,conclusion,status` output,
 *     already filtered to the default branch; they are read together.
 *     Prints {status, reason, thresholdDays?}:
 *       stale    file the finding
 *       fresh    no finding
 *       unknown  a run listing or the workflow could not be read: neither file
 *                nor resolve it
 * Exit 2 on a usage error. Nothing here writes a file.
 */

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import * as yaml from "js-yaml";
import { type Clock, SystemClock } from "./clock.ts";
import { isMapping } from "./suppressions.ts";

const DAILY_THRESHOLD_DAYS = 3;
const DEFAULT_THRESHOLD_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
const FAILED = new Set(["failure", "timed_out", "startup_failure"]);

export interface WorkflowListedRun {
  createdAt: string;
  conclusion: string | null;
  status: string;
}

export interface StalenessDecision {
  status: "stale" | "fresh" | "unknown";
  /** One line, the same on every run while nothing changes. */
  reason: string;
  thresholdDays?: number;
}

// ─── Schedule ─────────────────────────────────────────────────────────────────

const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
const WEEKDAYS = "sun mon tue wed thu fri sat".split(" ");

/** The values one cron field matches; null when it cannot be parsed. */
function cronField(
  field: string,
  min: number,
  max: number,
  names: string[] = [],
): Set<number> | null {
  const value = (text: string): number => {
    const named = names.indexOf(text.toLowerCase());
    if (named >= 0) return named + min;
    return /^\d+$/.test(text) ? Number(text) : Number.NaN;
  };
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const m = /^(\*|\w+(?:-\w+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    const [, range, step] = m;
    const [from, to] = range === "*" ? [] : range.split("-");
    const first = from === undefined ? min : value(from);
    // `a/n` runs from a to the end of the field.
    const last =
      to !== undefined
        ? value(to)
        : from === undefined || step !== undefined
          ? max
          : first;
    const by = step === undefined ? 1 : Number(step);
    if (!(first >= min && last <= max && first <= last && by > 0)) return null;
    for (let v = first; v <= last; v += by) values.add(v);
  }
  return values;
}

/** The weekdays (0 = Sunday) on which a cron entry fires every time. */
function weekdaysCovered(cron: string): number[] {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return [];
  const [, , dom, month, dow] = fields;
  const days = cronField(dom, 1, 31);
  const months = cronField(month, 1, 12, MONTHS);
  // 7 is also Sunday.
  const weekdays = cronField(dow, 0, 7, WEEKDAYS);
  if (!days || !weekdays || months?.size !== 12) return [];
  // With both day fields set, cron fires when either matches.
  if (days.size === 31 && (dom !== "*" || dow === "*"))
    return [0, 1, 2, 3, 4, 5, 6];
  return dow === "*" ? [] : [...weekdays].map((d) => d % 7);
}

/** True when the workflow's schedule fires at least once every day. */
export function isDailySchedule(workflow: string): boolean {
  let doc: unknown;
  try {
    doc = yaml.load(workflow);
  } catch {
    return false;
  }
  const on = isMapping(doc) ? doc.on : undefined;
  const schedule = isMapping(on) ? on.schedule : undefined;
  if (!Array.isArray(schedule)) return false;
  const covered = schedule.flatMap((entry) =>
    isMapping(entry) && typeof entry.cron === "string"
      ? weekdaysCovered(entry.cron)
      : [],
  );
  return new Set(covered).size === 7;
}

// ─── Staleness ────────────────────────────────────────────────────────────────

const isListedRun = (run: unknown): run is WorkflowListedRun =>
  isMapping(run) &&
  typeof run.status === "string" &&
  typeof run.createdAt === "string" &&
  !Number.isNaN(Date.parse(run.createdAt));

const unknown = (reason: string): StalenessDecision => ({
  status: "unknown",
  reason,
});

export function decideStaleness({
  runs,
  workflow,
  clock,
}: {
  runs: unknown;
  workflow: string;
  clock: Clock;
}): StalenessDecision {
  if (!Array.isArray(runs) || !runs.every(isListedRun))
    return unknown("the run listing could not be read");
  const completed = runs
    .filter((r) => r.status === "completed")
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const thresholdDays = isDailySchedule(workflow)
    ? DAILY_THRESHOLD_DAYS
    : DEFAULT_THRESHOLD_DAYS;
  const stale = (reason: string): StalenessDecision => ({
    status: "stale",
    reason,
    thresholdDays,
  });

  const [latest] = completed;
  if (latest && FAILED.has(latest.conclusion ?? ""))
    return stale(
      `the latest completed default-branch run failed (${latest.conclusion}, ${latest.createdAt})`,
    );
  const success = completed.find((r) => r.conclusion === "success");
  if (!success) return stale("no completed successful default-branch run");
  const age = clock.now().getTime() - Date.parse(success.createdAt);
  if (age > thresholdDays * DAY_MS)
    return stale(
      `the last successful default-branch run (${success.createdAt}) is more than ${thresholdDays} days old`,
    );
  return {
    status: "fresh",
    reason: `succeeded within ${thresholdDays} days`,
    thresholdDays,
  };
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

const USAGE =
  "usage: workflow-staleness.ts --workflow PATH --runs FILE [--runs FILE ...]";

interface CliDeps {
  clock: Clock;
  read: (path: string) => string;
  log: (line: string) => void;
  error: (line: string) => void;
}

export function main(argv: string[], deps: CliDeps): number {
  let workflow: string | undefined;
  let files: string[] | undefined;
  try {
    ({
      values: { workflow, runs: files },
    } = parseArgs({
      args: argv,
      options: {
        workflow: { type: "string" },
        runs: { type: "string", multiple: true },
      },
    }));
  } catch {
    files = undefined;
  }
  if (!workflow || !files?.length) {
    deps.error(USAGE);
    return 2;
  }
  let decision: StalenessDecision;
  try {
    // A failed `gh run list` leaves an empty file, which does not parse.
    const runs = files.flatMap((file) => {
      const listing: unknown = JSON.parse(deps.read(file));
      if (!Array.isArray(listing)) throw new Error(`${file}: not a run list`);
      return listing;
    });
    decision = decideStaleness({
      runs,
      workflow: deps.read(workflow),
      clock: deps.clock,
    });
  } catch (e) {
    decision = unknown(
      `the run listing or workflow could not be read: ${(e as Error).message}`,
    );
  }
  deps.log(JSON.stringify(decision));
  return 0;
}

if (import.meta.main)
  process.exit(
    main(process.argv.slice(2), {
      clock: SystemClock(),
      read: (path) => readFileSync(path, "utf8"),
      log: (l) => console.log(l),
      error: (l) => console.error(l),
    }),
  );
