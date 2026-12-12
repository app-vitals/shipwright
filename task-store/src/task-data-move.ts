/**
 * task-store/src/task-data-move.ts
 *
 * multi-account-3.3: move every account-scoped task-store record for a set of
 * repos to another account. The CLI lives in move-task-data.ts; the operator
 * runbook is in docs/task-data-move.md.
 *
 * Shape:
 * - planMove() works out exactly which rows move (by repo, plus whole
 *   sessions and their documents) and refuses unclear cases before anything
 *   is written. It only reads.
 * - applyMove() re-plans inside one serializable transaction and updates
 *   accountId on exactly those rows. It returns (and hands to beforeCommit,
 *   still inside the transaction) a receipt naming every row with where it
 *   came from, so applyReverse() can put back exactly what was moved.
 * - A rerun finds nothing left to move: rows already in their target account
 *   are never selected.
 *
 * Every table with an accountId column must be listed in ACCOUNT_SCOPED_TABLES.
 * The tool refuses to run when the database has one it does not know about,
 * and a unit test pins the list to prisma/schema.prisma.
 */

import type { Clock } from "./clock.ts";
import { SystemClock } from "./clock.ts";
import type { PrismaClient } from "./prisma-client.ts";

// ─── Tables ──────────────────────────────────────────────────────────────────

/** Tables whose rows move with their repo. */
export const MOVED_TABLES = [
  "Task",
  "PullRequest",
  "Session",
  "PlanDocument",
  "VerificationCheck",
  "CoverageSnapshot",
  "ReadinessSnapshot",
  "RepoCronRun",
  "PatrolFinding",
  "ReviewerOutcome",
  "ReviewFinding",
  "CiCheckResult",
  "BlockEpisode",
] as const;

/**
 * Account-scoped tables the tool checks but never moves: system cron
 * definitions and their trigger claims belong to the account, not a repo.
 * Only the `repos` selection of a definition is edited (see CronSelectionChange).
 */
export const CHECKED_TABLES = [
  "SystemCronDefinition",
  "SystemCronTrigger",
] as const;

export const ACCOUNT_SCOPED_TABLES = [
  ...MOVED_TABLES,
  ...CHECKED_TABLES,
] as const;

export type MovedTable = (typeof MOVED_TABLES)[number];
export type AccountScopedTable = (typeof ACCOUNT_SCOPED_TABLES)[number];
export type TableCounts = Record<AccountScopedTable, number>;

/** Model names in a Prisma schema that declare an `accountId` field. */
export function accountScopedModels(schema: string): string[] {
  const out: string[] = [];
  for (const m of schema.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
    if (/^\s*accountId\s/m.test(m[2] ?? "")) out.push(m[1] as string);
  }
  return out;
}

// ─── Errors ──────────────────────────────────────────────────────────────────

/** Thrown when the move is unclear or unsafe. Nothing has been written. */
export class MoveRefusedError extends Error {
  constructor(readonly reasons: string[]) {
    super(`task data move refused:\n- ${reasons.join("\n- ")}`);
    this.name = "MoveRefusedError";
  }
}

/** Thrown for a malformed mapping or receipt file. */
export class MoveInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MoveInputError";
  }
}

// ─── Mapping ─────────────────────────────────────────────────────────────────

export interface MappingEntry {
  repo: string;
  toAccountId: string;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Validates a mapping file: `{ "repos": [{ "repo": "org/repo",
 * "toAccountId": "..." }] }`. A repo listed twice (case-insensitively) is
 * refused, even when both entries name the same account.
 */
export function parseMapping(raw: unknown): MappingEntry[] {
  if (!isObject(raw)) {
    throw new MoveInputError("mapping must be a JSON object");
  }
  if (!Array.isArray(raw.repos)) {
    throw new MoveInputError('mapping must have a "repos" array');
  }
  if (raw.repos.length === 0) {
    throw new MoveInputError("mapping must list at least one repo");
  }
  const seen = new Set<string>();
  const out: MappingEntry[] = [];
  raw.repos.forEach((entry, i) => {
    if (!isObject(entry)) {
      throw new MoveInputError(`repos[${i}] must be an object`);
    }
    for (const key of Object.keys(entry)) {
      if (key !== "repo" && key !== "toAccountId") {
        throw new MoveInputError(`repos[${i}] has unknown field "${key}"`);
      }
    }
    const { repo, toAccountId } = entry;
    if (typeof repo !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
      throw new MoveInputError(`repos[${i}].repo must be "org/repo"`);
    }
    if (typeof toAccountId !== "string" || toAccountId.trim() === "") {
      throw new MoveInputError(
        `repos[${i}].toAccountId must be a non-empty string`,
      );
    }
    const key = repo.toLowerCase();
    if (seen.has(key)) {
      throw new MoveInputError(`repo "${repo}" is mapped more than once`);
    }
    seen.add(key);
    out.push({ repo, toAccountId });
  });
  return out;
}

// ─── Receipt ─────────────────────────────────────────────────────────────────

/** One moved row. For Session, `id` is the slug (its identity is account+slug). */
export interface MoveRow {
  table: MovedTable;
  id: string;
  from: string;
  to: string;
}

/**
 * One system cron's selected-repo list changing because a repo moved. Both
 * lists are recorded so reverse restores them exactly. Only `repos` is ever
 * written: enabled, schedule, and trigger history stay with the account.
 */
export interface CronSelectionChange {
  cronId: string;
  accountId: string;
  before: string[];
  after: string[];
}

export const RECEIPT_KIND = "shipwright-task-data-move";

export interface MoveReceipt {
  kind: typeof RECEIPT_KIND;
  version: 1;
  appliedAt: string;
  mapping: MappingEntry[];
  rows: MoveRow[];
  /** Absent in receipts written before cron selections were edited. */
  cronSelections?: CronSelectionChange[];
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

export function parseReceipt(raw: unknown): MoveReceipt {
  if (!isObject(raw) || raw.kind !== RECEIPT_KIND || raw.version !== 1) {
    throw new MoveInputError(
      `not a task data move receipt (expected kind "${RECEIPT_KIND}", version 1)`,
    );
  }
  if (!Array.isArray(raw.rows) || !Array.isArray(raw.mapping)) {
    throw new MoveInputError('receipt must have "rows" and "mapping" arrays');
  }
  for (const [i, row] of raw.rows.entries()) {
    if (
      !isObject(row) ||
      typeof row.id !== "string" ||
      typeof row.from !== "string" ||
      typeof row.to !== "string"
    ) {
      throw new MoveInputError(`receipt rows[${i}] is malformed`);
    }
    if (!(MOVED_TABLES as readonly unknown[]).includes(row.table)) {
      throw new MoveInputError(
        `receipt rows[${i}] names table "${String(row.table)}" the tool does not move`,
      );
    }
  }
  if (raw.cronSelections !== undefined) {
    if (!Array.isArray(raw.cronSelections)) {
      throw new MoveInputError('receipt "cronSelections" must be an array');
    }
    for (const [i, c] of raw.cronSelections.entries()) {
      if (
        !isObject(c) ||
        typeof c.cronId !== "string" ||
        typeof c.accountId !== "string" ||
        !isStringArray(c.before) ||
        !isStringArray(c.after)
      ) {
        throw new MoveInputError(`receipt cronSelections[${i}] is malformed`);
      }
    }
  }
  return raw as unknown as MoveReceipt;
}

// ─── Plan ────────────────────────────────────────────────────────────────────

/** The two raw-SQL methods the planner needs; a PrismaClient or its tx. */
export type Db = Pick<PrismaClient, "$queryRawUnsafe" | "$executeRawUnsafe">;

export interface MovePlan {
  rows: MoveRow[];
  counts: TableCounts;
  /** Reverse only: receipt rows no longer in the account they were moved to. */
  skipped: MoveRow[];
  /** System cron selected-repo lists that change (reverse: change back). */
  cronSelections: CronSelectionChange[];
  /** Reverse only: lists edited since the move, left alone. */
  skippedCronSelections: CronSelectionChange[];
}

function zeroCounts(): TableCounts {
  return Object.fromEntries(
    ACCOUNT_SCOPED_TABLES.map((t) => [t, 0]),
  ) as TableCounts;
}

function idColumn(table: MovedTable): string {
  return table === "Session" ? "slug" : "id";
}

/** Rows are identified by account + id: Session's id (slug) is per account. */
function identity(table: string, accountId: string, id: string): string {
  return `${table}\u0000${accountId}\u0000${id}`;
}

/** Lower-cased unique key (accountId excluded) for tables that have one. */
const UNIQUE_KEY_SQL: Partial<Record<MovedTable, string>> = {
  PullRequest: `lower("repo") || '#' || "prNumber"`,
  CoverageSnapshot: `lower("repo") || '@' || lower("commitSha")`,
  ReadinessSnapshot: `lower("repo") || '@' || lower("commitSha")`,
  PatrolFinding: `lower("cronId") || '|' || lower("repo") || '|' || lower("fingerprint")`,
  Session: `lower("slug")`,
  PlanDocument: `lower("session") || '|' || "kind"::text || '|' || "number"`,
};

async function unhandledTables(db: Db): Promise<string[]> {
  const rows = await db.$queryRawUnsafe<Array<{ table_name: string }>>(
    `SELECT DISTINCT table_name FROM information_schema.columns
      WHERE column_name = 'accountId' AND table_schema = current_schema()
      ORDER BY table_name;`,
  );
  const handled = new Set<string>(ACCOUNT_SCOPED_TABLES);
  return rows
    .map((r) => r.table_name)
    .filter((t) => !handled.has(t))
    .map(
      (t) =>
        `table "${t}" has an accountId column this tool does not handle; add it to ACCOUNT_SCOPED_TABLES in task-store/src/task-data-move.ts before moving data`,
    );
}

class PlanBuilder {
  readonly rows: MoveRow[] = [];
  private readonly seen = new Set<string>();

  add(table: MovedTable, id: string, from: string, to: string): void {
    const key = identity(table, from, id);
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.rows.push({ table, id, from, to });
  }

  has(table: MovedTable, accountId: string, id: string): boolean {
    return this.seen.has(identity(table, accountId, id));
  }
}

function describeTarget(
  repo: string,
  target: ReadonlyMap<string, string>,
): string {
  return `${repo} -> ${target.get(repo) ?? "(not in mapping)"}`;
}

/** The single mapped target of a set of repos, or undefined if unclear. */
function singleTarget(
  repos: Iterable<string>,
  target: ReadonlyMap<string, string>,
): string | undefined {
  const found = new Set<string>();
  for (const r of repos) {
    const t = target.get(r);
    if (t === undefined) return undefined;
    found.add(t);
  }
  return found.size === 1 ? [...found][0] : undefined;
}

/**
 * Works out every row that moves and refuses unclear cases. Reads only.
 * Throws MoveRefusedError listing every reason found.
 */
export async function planMove(
  db: Db,
  mapping: readonly MappingEntry[],
): Promise<MovePlan> {
  const unhandled = await unhandledTables(db);
  if (unhandled.length > 0) throw new MoveRefusedError(unhandled);

  // parseMapping already refuses duplicates; re-check for direct callers.
  const target = new Map<string, string>();
  for (const e of mapping) {
    const key = e.repo.toLowerCase();
    if (target.has(key)) {
      throw new MoveRefusedError([`repo "${e.repo}" is mapped more than once`]);
    }
    target.set(key, e.toAccountId);
  }
  const repos = [...target.keys()];
  const reasons: string[] = [];
  const plan = new PlanBuilder();

  // Repo-keyed tables with no session of their own.
  for (const table of [
    "PullRequest",
    "VerificationCheck",
    "CoverageSnapshot",
    "ReadinessSnapshot",
    "RepoCronRun",
    "PatrolFinding",
    // Review-pass rows copy their PR's repo, so they move with it.
    "ReviewerOutcome",
    "ReviewFinding",
    // CI results carry the repo directly.
    "CiCheckResult",
    "BlockEpisode",
  ] as const) {
    const rows = await db.$queryRawUnsafe<
      Array<{ id: string; accountId: string; repo: string }>
    >(
      `SELECT "id", "accountId", lower("repo") AS "repo" FROM "${table}"
        WHERE lower("repo") = ANY($1::text[]) ORDER BY "id";`,
      repos,
    );
    for (const r of rows) {
      const to = target.get(r.repo) as string;
      if (r.accountId !== to) plan.add(table, r.id, r.accountId, to);
    }
  }

  // Sessions touched by a moving task, document or home repo. A session moves
  // whole (row, every task, every document) or not at all.
  const sessionKeys = new Map<string, { accountId: string; lslug: string }>();
  const touch = (accountId: string, slug: string | null) => {
    if (slug === null) return;
    const lslug = slug.toLowerCase();
    sessionKeys.set(`${accountId}\u0000${lslug}`, { accountId, lslug });
  };

  const repoTasks = await db.$queryRawUnsafe<
    Array<{
      id: string;
      accountId: string;
      repo: string;
      session: string | null;
    }>
  >(
    `SELECT "id", "accountId", lower("repo") AS "repo", "session" FROM "Task"
      WHERE lower("repo") = ANY($1::text[]) ORDER BY "id";`,
    repos,
  );
  for (const t of repoTasks) {
    const to = target.get(t.repo) as string;
    if (t.accountId === to) continue;
    if (t.session === null) plan.add("Task", t.id, t.accountId, to);
    else touch(t.accountId, t.session);
  }

  const repoDocs = await db.$queryRawUnsafe<
    Array<{ id: string; accountId: string; session: string; repos: string[] }>
  >(
    `SELECT "id", "accountId", "session",
            array_append(array(SELECT lower(x) FROM unnest("repos") AS x), lower("repo")) AS "repos"
       FROM "PlanDocument"
      WHERE lower("repo") = ANY($1::text[])
         OR EXISTS (SELECT 1 FROM unnest("repos") AS x WHERE lower(x) = ANY($1::text[]))
      ORDER BY "id";`,
    repos,
  );
  for (const d of repoDocs) {
    if (d.repos.some((r) => target.has(r) && target.get(r) !== d.accountId)) {
      touch(d.accountId, d.session);
    }
  }

  const homeSessions = await db.$queryRawUnsafe<
    Array<{ slug: string; accountId: string; homeRepo: string }>
  >(
    `SELECT "slug", "accountId", lower("homeRepo") AS "homeRepo" FROM "Session"
      WHERE lower("homeRepo") = ANY($1::text[]);`,
    repos,
  );
  for (const s of homeSessions) {
    if (target.get(s.homeRepo) !== s.accountId) touch(s.accountId, s.slug);
  }

  for (const { accountId, lslug } of sessionKeys.values()) {
    const sessions = await db.$queryRawUnsafe<
      Array<{ slug: string; homeRepo: string | null }>
    >(
      `SELECT "slug", lower("homeRepo") AS "homeRepo" FROM "Session"
        WHERE "accountId" = $1 AND lower("slug") = $2;`,
      accountId,
      lslug,
    );
    const tasks = await db.$queryRawUnsafe<
      Array<{ id: string; repo: string | null }>
    >(
      `SELECT "id", lower("repo") AS "repo" FROM "Task"
        WHERE "accountId" = $1 AND lower("session") = $2 ORDER BY "id";`,
      accountId,
      lslug,
    );
    const docs = await db.$queryRawUnsafe<
      Array<{ id: string; repos: string[] }>
    >(
      `SELECT "id",
              array_append(array(SELECT lower(x) FROM unnest("repos") AS x), lower("repo")) AS "repos"
         FROM "PlanDocument"
        WHERE "accountId" = $1 AND lower("session") = $2 ORDER BY "id";`,
      accountId,
      lslug,
    );
    const label = `session "${sessions[0]?.slug ?? lslug}" in account ${accountId}`;

    const sessionRepos = new Set<string>();
    for (const t of tasks) if (t.repo) sessionRepos.add(t.repo);
    for (const s of sessions) if (s.homeRepo) sessionRepos.add(s.homeRepo);
    if (sessionRepos.size === 0) {
      for (const d of docs) for (const r of d.repos) sessionRepos.add(r);
    }
    const to = singleTarget(sessionRepos, target);
    if (to === undefined) {
      reasons.push(
        `${label} spans accounts: ${[...sessionRepos]
          .sort()
          .map((r) => describeTarget(r, target))
          .join(", ")}. Split it or map all its repos to one account.`,
      );
      continue;
    }
    let docsOk = true;
    for (const d of docs) {
      if (singleTarget(d.repos, target) !== to) {
        docsOk = false;
        reasons.push(
          `document ${d.id} (${label}) spans accounts: ${[...new Set(d.repos)]
            .sort()
            .map((r) => describeTarget(r, target))
            .join(", ")}; its session moves to ${to}.`,
        );
      }
    }
    if (!docsOk || to === accountId) continue;
    for (const s of sessions) plan.add("Session", s.slug, accountId, to);
    for (const t of tasks) plan.add("Task", t.id, accountId, to);
    for (const d of docs) plan.add("PlanDocument", d.id, accountId, to);
  }

  // A verification check must land in the same account as the task and PR it
  // points at.
  const checks = await db.$queryRawUnsafe<
    Array<{
      id: string;
      accountId: string;
      taskId: string | null;
      prRecordId: string | null;
    }>
  >(
    `SELECT "id", "accountId", "taskId", "prRecordId" FROM "VerificationCheck"
      WHERE "taskId" = ANY($1::text[]) OR "prRecordId" = ANY($2::text[])
         OR "id" = ANY($3::text[]);`,
    plan.rows.filter((r) => r.table === "Task").map((r) => r.id),
    plan.rows.filter((r) => r.table === "PullRequest").map((r) => r.id),
    plan.rows.filter((r) => r.table === "VerificationCheck").map((r) => r.id),
  );
  const destination = (table: MovedTable, accountId: string, id: string) =>
    plan.rows.find(
      (r) => r.table === table && r.from === accountId && r.id === id,
    )?.to;
  for (const c of checks) {
    const mine = destination("VerificationCheck", c.accountId, c.id);
    for (const [table, parent] of [
      ["Task", c.taskId],
      ["PullRequest", c.prRecordId],
    ] as const) {
      if (parent === null) continue;
      const parentTo = destination(table, c.accountId, parent);
      if ((mine ?? c.accountId) !== (parentTo ?? c.accountId)) {
        reasons.push(
          `verification check ${c.id} would end up in ${mine ?? c.accountId} but its ${table} ${parent} in ${parentTo ?? c.accountId}`,
        );
      }
    }
  }

  const cronSelections = await planCronSelections(db, target);

  reasons.push(...(await collisions(db, plan)));
  if (reasons.length > 0) throw new MoveRefusedError(reasons);
  return finish(plan.rows, [], cronSelections, []);
}

/** Per-table counts for a list of moved rows (checked tables stay 0). */
export function countRows(rows: readonly MoveRow[]): TableCounts {
  const counts = zeroCounts();
  for (const r of rows) counts[r.table] += 1;
  return counts;
}

function finish(
  rows: MoveRow[],
  skipped: MoveRow[],
  cronSelections: CronSelectionChange[],
  skippedCronSelections: CronSelectionChange[],
): MovePlan {
  return {
    rows,
    counts: countRows(rows),
    skipped,
    cronSelections,
    skippedCronSelections,
  };
}

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * System crons are account-owned, so a moved repo is dropped from every
 * other account's selected list and added to the target account's list for
 * the same cron id, if that account has one with a selected list. Never
 * creates, enables or otherwise edits a cron.
 */
async function planCronSelections(
  db: Db,
  target: ReadonlyMap<string, string>,
): Promise<CronSelectionChange[]> {
  const repos = [...target.keys()];
  const hits = await db.$queryRawUnsafe<
    Array<{ id: string; accountId: string; repos: string[] }>
  >(
    `SELECT "id", "accountId", "repos" FROM "SystemCronDefinition"
      WHERE "repoScope" = 'selected'
        AND EXISTS (SELECT 1 FROM unnest("repos") AS x WHERE lower(x) = ANY($1::text[]))
      ORDER BY "id", "accountId";`,
    repos,
  );
  const changes = new Map<string, CronSelectionChange>();
  const key = (accountId: string, id: string) => `${accountId}\u0000${id}`;
  for (const c of hits) {
    // Start from what earlier iterations already planned for this cron (a
    // repo moving in from another account), so opposite-direction moves of
    // the same cron id accumulate instead of overwriting each other.
    const prior = changes.get(key(c.accountId, c.id));
    const base = prior?.after ?? c.repos;
    const moved = base.filter((r) => {
      const to = target.get(r.toLowerCase());
      return to !== undefined && to !== c.accountId;
    });
    if (moved.length === 0) continue;
    const after = base.filter((r) => !moved.includes(r));
    changes.set(key(c.accountId, c.id), {
      cronId: c.id,
      accountId: c.accountId,
      before: prior?.before ?? c.repos,
      after,
    });
    for (const r of moved) {
      const to = target.get(r.toLowerCase()) as string;
      const [dest] = await db.$queryRawUnsafe<Array<{ repos: string[] }>>(
        `SELECT "repos" FROM "SystemCronDefinition"
          WHERE "accountId" = $1 AND "id" = $2 AND "repoScope" = 'selected';`,
        to,
        c.id,
      );
      if (dest === undefined) continue;
      const prior = changes.get(key(to, c.id));
      const current = prior?.after ?? dest.repos;
      if (current.some((x) => x.toLowerCase() === r.toLowerCase())) continue;
      changes.set(key(to, c.id), {
        cronId: c.id,
        accountId: to,
        before: prior?.before ?? dest.repos,
        after: [...current, r],
      });
    }
  }
  return [...changes.values()];
}

async function writeCronSelections(
  tx: Db,
  changes: readonly CronSelectionChange[],
  direction: "forward" | "reverse",
): Promise<void> {
  for (const c of changes) {
    const [from, to] =
      direction === "forward" ? [c.before, c.after] : [c.after, c.before];
    const updated = await tx.$executeRawUnsafe(
      `UPDATE "SystemCronDefinition" SET "repos" = $1::text[]
        WHERE "accountId" = $2 AND "id" = $3 AND "repos" = $4::text[];`,
      to,
      c.accountId,
      c.cronId,
      from,
    );
    if (updated !== 1) {
      throw new Error(
        `system cron ${c.cronId} in account ${c.accountId}: selection changed during the move; nothing was changed`,
      );
    }
  }
}

/**
 * Unique-key collisions in each destination account, against rows already
 * there and between moving rows. Also refuses moving a session into an account
 * whose tasks or documents already use that slug.
 */
async function collisions(db: Db, plan: PlanBuilder): Promise<string[]> {
  const reasons: string[] = [];
  for (const [table, keySql] of Object.entries(UNIQUE_KEY_SQL) as Array<
    [MovedTable, string]
  >) {
    const moving = plan.rows.filter((r) => r.table === table);
    if (moving.length === 0) continue;
    const col = idColumn(table);
    const movingKeys = await db.$queryRawUnsafe<
      Array<{ id: string; accountId: string; key: string }>
    >(
      `SELECT "${col}" AS "id", "accountId", ${keySql} AS "key" FROM "${table}"
        WHERE "${col}" = ANY($1::text[]);`,
      moving.map((r) => r.id),
    );
    const keyOf = new Map(
      movingKeys.map((k) => [identity(table, k.accountId, k.id), k.key]),
    );
    const keys = [...new Set(keyOf.values())];
    const existing = await db.$queryRawUnsafe<
      Array<{ id: string; accountId: string; key: string }>
    >(
      `SELECT "${col}" AS "id", "accountId", ${keySql} AS "key" FROM "${table}"
        WHERE ${keySql} = ANY($1::text[]);`,
      keys,
    );
    const claimed = new Map<string, MoveRow>();
    for (const r of moving) {
      const key = keyOf.get(identity(table, r.from, r.id));
      if (key === undefined) continue;
      const slot = `${r.to}\u0000${key}`;
      const other = claimed.get(slot);
      if (other) {
        reasons.push(
          `${table} ${r.id} (from ${r.from}) and ${other.id} (from ${other.from}) would collide in account ${r.to} on key ${key}`,
        );
        continue;
      }
      claimed.set(slot, r);
      for (const e of existing) {
        if (
          e.accountId === r.to &&
          e.key === key &&
          !plan.has(table, e.accountId, e.id)
        ) {
          reasons.push(
            `${table} ${r.id} (from ${r.from}) would collide in account ${r.to} with existing ${table} ${e.id} on key ${key}`,
          );
        }
      }
    }
  }

  for (const s of plan.rows.filter((r) => r.table === "Session")) {
    for (const table of ["Task", "PlanDocument"] as const) {
      const users = await db.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT "id" FROM "${table}"
          WHERE "accountId" = $1 AND lower("session") = lower($2) ORDER BY "id";`,
        s.to,
        s.id,
      );
      const clashing = users.filter((u) => !plan.has(table, s.to, u.id));
      if (clashing.length > 0) {
        reasons.push(
          `Session ${s.id} (from ${s.from}): account ${s.to} already has ${table} ${clashing.map((u) => u.id).join(", ")} in a session with that slug`,
        );
      }
    }
  }
  return reasons;
}

// ─── Apply ───────────────────────────────────────────────────────────────────

const TX_OPTIONS = {
  isolationLevel: "Serializable",
  maxWait: 30_000,
  timeout: 10 * 60_000,
} as const;

async function writeRows(tx: Db, rows: readonly MoveRow[]): Promise<void> {
  const groups = new Map<string, MoveRow[]>();
  for (const r of rows) {
    const key = `${r.table}\u0000${r.from}\u0000${r.to}`;
    const list = groups.get(key) ?? [];
    list.push(r);
    groups.set(key, list);
  }
  for (const group of groups.values()) {
    const { table, from, to } = group[0] as MoveRow;
    const col = idColumn(table);
    const updated = await tx.$executeRawUnsafe(
      `UPDATE "${table}" SET "accountId" = $1
        WHERE "accountId" = $2 AND "${col}" = ANY($3::text[]);`,
      to,
      from,
      group.map((r) => r.id),
    );
    if (updated !== group.length) {
      // Rolls the whole transaction back.
      throw new Error(
        `${table}: expected to move ${group.length} row(s) from ${from} to ${to}, moved ${updated}; nothing was changed`,
      );
    }
  }
}

export interface ApplyOptions {
  /**
   * Called with the receipt inside the transaction, before commit. If it
   * throws, nothing is moved — the CLI writes the receipt file here so a
   * committed move always has a receipt.
   */
  beforeCommit?: (receipt: MoveReceipt) => void | Promise<void>;
  clock?: Clock;
}

/** Plans and moves in one serializable transaction. */
export async function applyMove(
  db: PrismaClient,
  mapping: readonly MappingEntry[],
  opts: ApplyOptions = {},
): Promise<MoveReceipt> {
  const clock = opts.clock ?? SystemClock();
  return db.$transaction(async (tx) => {
    const plan = await planMove(tx, mapping);
    await writeRows(tx, plan.rows);
    await writeCronSelections(tx, plan.cronSelections, "forward");
    const receipt: MoveReceipt = {
      kind: RECEIPT_KIND,
      version: 1,
      appliedAt: clock.now().toISOString(),
      mapping: [...mapping],
      rows: plan.rows,
      cronSelections: plan.cronSelections,
    };
    await opts.beforeCommit?.(receipt);
    return receipt;
  }, TX_OPTIONS);
}

// ─── Reverse ─────────────────────────────────────────────────────────────────

/**
 * Plans putting back the receipt's rows. Only rows still in the account they
 * were moved to are moved back (the rest are reported as skipped), so it is
 * safe to rerun and never touches rows created after the move.
 */
export async function planReverse(
  db: Db,
  receipt: MoveReceipt,
): Promise<MovePlan> {
  const unhandled = await unhandledTables(db);
  if (unhandled.length > 0) throw new MoveRefusedError(unhandled);

  const plan = new PlanBuilder();
  const skipped: MoveRow[] = [];
  for (const table of MOVED_TABLES) {
    const rows = receipt.rows.filter((r) => r.table === table);
    if (rows.length === 0) continue;
    const col = idColumn(table);
    const present = await db.$queryRawUnsafe<
      Array<{ id: string; accountId: string }>
    >(
      `SELECT "${col}" AS "id", "accountId" FROM "${table}"
        WHERE "${col}" = ANY($1::text[]);`,
      rows.map((r) => r.id),
    );
    const here = new Set(
      present.map((p) => identity(table, p.accountId, p.id)),
    );
    for (const r of rows) {
      if (here.has(identity(table, r.to, r.id))) {
        plan.add(table, r.id, r.to, r.from);
      } else {
        skipped.push(r);
      }
    }
  }
  const cronSelections: CronSelectionChange[] = [];
  const skippedCron: CronSelectionChange[] = [];
  for (const c of receipt.cronSelections ?? []) {
    const [now] = await db.$queryRawUnsafe<Array<{ repos: string[] }>>(
      `SELECT "repos" FROM "SystemCronDefinition"
        WHERE "accountId" = $1 AND "id" = $2;`,
      c.accountId,
      c.cronId,
    );
    if (now !== undefined && sameList(now.repos, c.after)) {
      cronSelections.push(c);
    } else {
      skippedCron.push(c);
    }
  }
  const reasons = await collisions(db, plan);
  if (reasons.length > 0) throw new MoveRefusedError(reasons);
  return finish(plan.rows, skipped, cronSelections, skippedCron);
}

/** Moves the receipt's rows back in one serializable transaction. */
export async function applyReverse(
  db: PrismaClient,
  receipt: MoveReceipt,
): Promise<MovePlan> {
  return db.$transaction(async (tx) => {
    const plan = await planReverse(tx, receipt);
    await writeRows(tx, plan.rows);
    await writeCronSelections(tx, plan.cronSelections, "reverse");
    return plan;
  }, TX_OPTIONS);
}

// ─── Output ──────────────────────────────────────────────────────────────────

/** One line per handled table: name, count, and a note for checked tables. */
export function formatCounts(counts: TableCounts): string {
  const width = Math.max(...ACCOUNT_SCOPED_TABLES.map((t) => t.length));
  return ACCOUNT_SCOPED_TABLES.map((t) => {
    const note = (CHECKED_TABLES as readonly string[]).includes(t)
      ? "  (checked, never moved)"
      : "";
    return `  ${t.padEnd(width)}  ${String(counts[t]).padStart(6)}${note}`;
  }).join("\n");
}

/** One line per system cron selection change, plus a note for emptied lists. */
export function formatCronSelections(
  changes: readonly CronSelectionChange[],
): string[] {
  const lines: string[] = [];
  for (const c of changes) {
    const removed = c.before.filter((r) => !c.after.includes(r));
    const added = c.after.filter((r) => !c.before.includes(r));
    const parts = [
      ...removed.map((r) => `remove ${r}`),
      ...added.map((r) => `add ${r}`),
    ];
    lines.push(
      `  system cron "${c.cronId}" in account ${c.accountId}: ${parts.join(", ")}`,
    );
    if (c.after.length === 0) {
      lines.push(
        `  WARNING: system cron "${c.cronId}" in account ${c.accountId} now selects no repos (it stays enabled)`,
      );
    }
  }
  return lines;
}
