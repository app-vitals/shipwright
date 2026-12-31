/**
 * admin/src/coding/adherence-facts-double.ts
 *
 * Test helper: answers GET /adherence-facts from in-memory rows the way the
 * task-store does: `tasks` pages (each task carrying its `checks`,
 * `gateEvents` and `closingEvents`), then `prs` pages (each PR carrying its
 * `gateEvents`, `closingEvents` and any run facts), following `nextCursor` until null. Rows
 * are narrowed by `?accountId=`. Shared by the adherence tests.
 */

type Row = Record<string, unknown>;

export interface AdherenceFactRows {
  tasks: Row[];
  prs?: Row[];
  checks?: Row[];
  /** PR gate events, each keyed by `repo` and `prNumber`. */
  gateEvents?: Row[];
  /** Task gate events, each keyed by `taskId`. */
  taskGateEvents?: Row[];
  /** Closing-message events, keyed by `taskId` or `repo` and `prNumber`. */
  closingEvents?: Row[];
  /**
   * PR run facts (`lifecycleEvents`, `resolvedFindings`,
   * `privateScanStatuses`), keyed by `repo` and `prNumber`. A PR without an
   * entry carries none, like an older task store.
   */
  prRunFacts?: Row[];
}

/** A closing event as the task store returns it: never the message text. */
const closingEvent = ({ runId, statedReasons, stepsRan }: Row) => ({
  runId,
  statedReasons: statedReasons ?? [],
  stepsRan: stepsRan ?? [],
});

export function adherenceFactsResponse(
  url: URL,
  data: AdherenceFactRows,
): Response {
  const acct = url.searchParams.get("accountId");
  const inAcct = (r: Row) => !acct || r.accountId === acct;
  const limit = Number(url.searchParams.get("limit") ?? "200");
  const cursor = url.searchParams.get("cursor") ?? "tasks:0";
  const [phase, offset] = cursor.split(":") as ["tasks" | "prs", string];
  const start = Number(offset);

  if (phase === "tasks") {
    const rows = data.tasks.filter(inAcct);
    const page = rows.slice(start, start + limit).map((t) => ({
      ...t,
      checks: (data.checks ?? []).filter(
        (c) =>
          c.taskId === t.id &&
          (c.accountId === undefined || c.accountId === t.accountId),
      ),
      gateEvents: (data.taskGateEvents ?? [])
        .filter((e) => e.taskId === t.id)
        .map(({ taskId: _taskId, ...e }) => e),
      closingEvents: (data.closingEvents ?? [])
        .filter((e) => e.taskId === t.id)
        .map(closingEvent),
    }));
    const next =
      start + limit < rows.length ? `tasks:${start + limit}` : "prs:0";
    return Response.json({ phase, tasks: page, prs: [], nextCursor: next });
  }
  const rows = (data.prs ?? []).filter(inAcct);
  const page = rows.slice(start, start + limit).map((p) => ({
    ...p,
    ...(data.prRunFacts ?? []).find(
      (f) => f.repo === p.repo && f.prNumber === p.prNumber,
    ),
    gateEvents: (data.gateEvents ?? []).filter(
      (e) => e.repo === p.repo && e.prNumber === p.prNumber,
    ),
    closingEvents: (data.closingEvents ?? [])
      .filter((e) => e.repo === p.repo && e.prNumber === p.prNumber)
      .map(closingEvent),
  }));
  return Response.json({
    phase,
    tasks: [],
    prs: page,
    nextCursor: start + limit < rows.length ? `prs:${start + limit}` : null,
  });
}
