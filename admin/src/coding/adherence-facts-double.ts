/**
 * admin/src/coding/adherence-facts-double.ts
 *
 * Test helper: answers GET /adherence-facts from in-memory rows the way the
 * task-store does: `tasks` pages (each task carrying its `checks`), then `prs`
 * pages (each PR carrying its `gateEvents`), following `nextCursor` until null.
 * Rows are narrowed by `?accountId=`. Shared by the adherence integration tests.
 */

type Row = Record<string, unknown>;

export interface AdherenceFactRows {
  tasks: Row[];
  prs?: Row[];
  checks?: Row[];
  gateEvents?: Row[];
}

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
    }));
    const next =
      start + limit < rows.length ? `tasks:${start + limit}` : "prs:0";
    return Response.json({ phase, tasks: page, prs: [], nextCursor: next });
  }
  const rows = (data.prs ?? []).filter(inAcct);
  const page = rows.slice(start, start + limit).map((p) => ({
    ...p,
    gateEvents: (data.gateEvents ?? []).filter(
      (e) => e.repo === p.repo && e.prNumber === p.prNumber,
    ),
  }));
  return Response.json({
    phase,
    tasks: [],
    prs: page,
    nextCursor: start + limit < rows.length ? `prs:${start + limit}` : null,
  });
}
