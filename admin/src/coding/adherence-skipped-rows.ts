/**
 * admin/src/coding/adherence-skipped-rows.ts
 * The skipped-steps rows: the row builder behind the admin JSON read
 * (GET /agents/all/cron-runs/adherence-skipped) and the CSV cells the metrics
 * export (quality/adherence-skipped) writes for that read's rows. Pure: no
 * I/O, no imports at runtime, so the metrics service can use it without the
 * admin service.
 */

/** The step fields the builder reads from a per-run row. */
export interface SkippedRunStepLike {
  stepNumber: string;
  title: string;
  status: string;
  reason?: string;
  reasonSource?: string;
}

/** The per-run fields the builder reads (admin ItemRunRow). */
export interface SkippedRunLike {
  runId: string;
  command: string;
  startedAt: string | null;
  pr: { repo: string | null; number: number } | null;
  steps: SkippedRunStepLike[];
}

/** One skipped (or unmeasured-with-a-reason) step of one run. */
export interface SkippedStepRow {
  command: string;
  runId: string;
  startedAt: string | null;
  repo: string | null;
  prNumber: number | null;
  stepNumber: string;
  title: string;
  /** `skipped`, or `unmeasured` for a step that carries a stated reason. */
  status: "skipped" | "unmeasured";
  reason: string | null;
  reasonSource: string | null;
}

/**
 * One row per skipped step, plus one per unmeasured step that carries a
 * reason (one the run stated, a run whose record was lost or cut off, or review
 * 10.4 with no scan status stored), in run then step order.
 */
export function skippedStepRows(
  runs: readonly SkippedRunLike[],
): SkippedStepRow[] {
  const rows: SkippedStepRow[] = [];
  for (const run of runs) {
    for (const step of run.steps) {
      if (
        step.status !== "skipped" &&
        !(step.status === "unmeasured" && step.reason)
      ) {
        continue;
      }
      rows.push({
        command: run.command,
        runId: run.runId,
        startedAt: run.startedAt,
        repo: run.pr?.repo ?? null,
        prNumber: run.pr?.number ?? null,
        stepNumber: step.stepNumber,
        title: step.title,
        status: step.status === "skipped" ? "skipped" : "unmeasured",
        reason: step.reason ?? null,
        reasonSource: step.reasonSource ?? null,
      });
    }
  }
  return rows;
}

/** The CSV line for a row: nulls become empty cells. */
export function skippedStepCsvCells(row: SkippedStepRow): (string | number)[] {
  return [
    row.command,
    row.runId,
    row.startedAt ?? "",
    row.repo ?? "",
    row.prNumber ?? "",
    row.stepNumber,
    row.title,
    row.reason ?? "",
    row.reasonSource ?? "",
  ];
}
