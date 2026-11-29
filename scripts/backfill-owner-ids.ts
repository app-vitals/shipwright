/**
 * scripts/backfill-owner-ids.ts
 *
 * Operator script (ACM-3.1): map the email `owner` on Task, Session and
 * PlanDocument rows to the principal columns `ownerId` / `ownerType`.
 *
 * - The email is resolved through the platform principal lookup
 *   (GET /principals/by-email on the admin API, ACM-1.1; admin key required),
 *   case-insensitively. An overrides file maps hand-matched emails and wins
 *   over the lookup.
 * - Emails that resolve to nothing stay NULL and are listed per table with
 *   row counts (this is the whole point of --dry-run).
 * - Apply only touches rows whose `ownerId` is still NULL, so it is
 *   idempotent and never overwrites a principal set by a write path.
 * - The email `owner` columns are never modified.
 *
 * Usage: bun scripts/backfill-owner-ids.ts [--dry-run] [--overrides <file.json>]
 * Env:   DATABASE_URL_SHIPWRIGHT_TASK_STORE  (task-store Postgres)
 *        SHIPWRIGHT_API_URL, SHIPWRIGHT_ADMIN_API_KEY  (admin API, principal lookup)
 *
 * Overrides file: {"<email>": {"id": "<AccountMember.id | Agent.id>", "type": "user" | "agent"}}
 */

import { readFileSync } from "node:fs";

export const TABLES = ["Task", "Session", "PlanDocument"] as const;
export type Table = (typeof TABLES)[number];

export interface Principal {
  id: string;
  type: "user" | "agent";
}

/** Resolves a normalized (trimmed, lowercased) email to a principal, or null. */
export type OwnerResolver = (email: string) => Promise<Principal | null>;

export interface PendingOwner {
  /** Exact stored `owner` value (case preserved). */
  owner: string;
  count: number;
}

export interface BackfillStore {
  /** Distinct non-null owners (with row counts) on rows whose ownerId is still NULL. */
  pendingOwners(table: Table): Promise<PendingOwner[]>;
  /** Rows with a NULL owner (never backfillable). */
  nullOwnerCount(table: Table): Promise<number>;
  /** Sets ownerId/ownerType where owner = value AND ownerId IS NULL; returns rows changed. */
  apply(table: Table, owner: string, principal: Principal): Promise<number>;
}

export interface TableReport {
  /** Rows written (always 0 on --dry-run). */
  updated: number;
  /** Rows that map to a principal (what apply would write). */
  wouldUpdate: number;
  nullOwnerRows: number;
  unmapped: PendingOwner[];
}

export interface BackfillReport {
  dryRun: boolean;
  tables: Record<Table, TableReport>;
}

export const normalizeOwner = (owner: string): string =>
  owner.trim().toLowerCase();

const isPrincipalType = (v: unknown): v is Principal["type"] =>
  v === "user" || v === "agent";

/** Parses the overrides JSON into a map keyed by normalized email. */
export function parseOverrides(json: string): Map<string, Principal> {
  const raw: unknown = JSON.parse(json);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("overrides file must be a JSON object keyed by email");
  }
  const out = new Map<string, Principal>();
  for (const [email, v] of Object.entries(raw)) {
    const entry = v as { id?: unknown; type?: unknown } | null;
    if (!entry || typeof entry.id !== "string" || entry.id.length === 0) {
      throw new Error(`override for '${email}': id must be a non-empty string`);
    }
    if (!isPrincipalType(entry.type)) {
      throw new Error(
        `override for '${email}': type must be 'user' or 'agent'`,
      );
    }
    out.set(normalizeOwner(email), { id: entry.id, type: entry.type });
  }
  return out;
}

export interface RunBackfillOptions {
  store: BackfillStore;
  resolve: OwnerResolver;
  overrides?: Map<string, Principal>;
  dryRun: boolean;
}

export async function runBackfill(
  opts: RunBackfillOptions,
): Promise<BackfillReport> {
  const cache = new Map<string, Principal | null>();
  const lookup = async (owner: string): Promise<Principal | null> => {
    const key = normalizeOwner(owner);
    if (cache.has(key)) return cache.get(key) ?? null;
    const found = opts.overrides?.get(key) ?? (await opts.resolve(key));
    cache.set(key, found);
    return found;
  };

  const tables = {} as Record<Table, TableReport>;
  for (const table of TABLES) {
    const report: TableReport = {
      updated: 0,
      wouldUpdate: 0,
      nullOwnerRows: await opts.store.nullOwnerCount(table),
      unmapped: [],
    };
    for (const pending of await opts.store.pendingOwners(table)) {
      const principal = await lookup(pending.owner);
      if (!principal) {
        report.unmapped.push(pending);
        continue;
      }
      report.wouldUpdate += pending.count;
      if (!opts.dryRun) {
        report.updated += await opts.store.apply(
          table,
          pending.owner,
          principal,
        );
      }
    }
    report.unmapped.sort(
      (a, b) => b.count - a.count || a.owner.localeCompare(b.owner),
    );
    tables[table] = report;
  }
  return { dryRun: opts.dryRun, tables };
}

export function formatReport(r: BackfillReport): string {
  const lines: string[] = [
    r.dryRun
      ? "DRY RUN: nothing written."
      : "Applied (idempotent; unmapped owners left NULL).",
  ];
  for (const table of TABLES) {
    const t = r.tables[table];
    lines.push(
      `${table}: ${r.dryRun ? `${t.wouldUpdate} rows would be updated` : `${t.updated} rows updated`}, ${t.nullOwnerRows} rows with no owner`,
    );
    const unmappedRows = t.unmapped.reduce((n, u) => n + u.count, 0);
    lines.push(
      `  unmapped owners: ${t.unmapped.length} distinct, ${unmappedRows} rows`,
    );
    for (const u of t.unmapped) {
      lines.push(`    ${u.owner}  (${u.count} rows)`);
    }
  }
  return lines.join("\n");
}

export interface CliArgs {
  dryRun: boolean;
  overrides: string | null;
}

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { dryRun: false, overrides: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--overrides") {
      const v = argv[++i];
      if (!v) throw new Error("--overrides requires a path");
      args.overrides = v;
    } else throw new Error(`unknown argument: ${a}`);
  }
  return args;
}

// ---------------------------------------------------------------------------
// Real implementations (wired by the entrypoint; tests inject doubles)
// ---------------------------------------------------------------------------

/** Minimal surface of PrismaClient the store needs (raw SQL, fixed table names). */
export interface RawSqlClient {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
}

/** Postgres store. Table names come from the closed TABLES list, never from input. */
export function createPrismaBackfillStore(db: RawSqlClient): BackfillStore {
  return {
    async pendingOwners(table) {
      const rows = await db.$queryRawUnsafe<
        Array<{ owner: string; count: number }>
      >(
        `SELECT "owner", count(*)::int AS count FROM "${table}" WHERE "owner" IS NOT NULL AND "ownerId" IS NULL GROUP BY "owner"`,
      );
      return rows.map((r) => ({ owner: r.owner, count: r.count }));
    },
    async nullOwnerCount(table) {
      const rows = await db.$queryRawUnsafe<Array<{ count: number }>>(
        `SELECT count(*)::int AS count FROM "${table}" WHERE "owner" IS NULL`,
      );
      return rows[0]?.count ?? 0;
    },
    apply(table, owner, principal) {
      return db.$executeRawUnsafe(
        `UPDATE "${table}" SET "ownerId" = $1, "ownerType" = $2 WHERE "owner" = $3 AND "ownerId" IS NULL`,
        principal.id,
        principal.type,
        owner,
      );
    },
  };
}

/** Principal lookup over the admin API: GET /principals/by-email (404 means unmapped). */
export function createHttpResolver(opts: {
  apiUrl: string;
  apiKey: string;
  fetch?: typeof fetch;
}): OwnerResolver {
  const base = opts.apiUrl.replace(/\/+$/, "");
  const fetchFn = opts.fetch ?? fetch;
  return async (email) => {
    const res = await fetchFn(
      `${base}/principals/by-email?email=${encodeURIComponent(email)}`,
      { headers: { Authorization: `Bearer ${opts.apiKey}` } },
    );
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(
        `GET /principals/by-email -> ${res.status} for '${email}'`,
      );
    }
    const body = (await res.json()) as { id?: unknown; type?: unknown };
    if (typeof body.id !== "string" || !isPrincipalType(body.type)) {
      throw new Error(`unexpected principal response for '${email}'`);
    }
    return { id: body.id, type: body.type };
  };
}

if (import.meta.main) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const dbUrl = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE;
    const apiUrl = process.env.SHIPWRIGHT_API_URL;
    const apiKey = process.env.SHIPWRIGHT_ADMIN_API_KEY;
    const missing = [
      ["DATABASE_URL_SHIPWRIGHT_TASK_STORE", dbUrl],
      ["SHIPWRIGHT_API_URL", apiUrl],
      ["SHIPWRIGHT_ADMIN_API_KEY", apiKey],
    ]
      .filter(([, v]) => !v)
      .map(([k]) => k);
    if (missing.length > 0) {
      throw new Error(`missing env: ${missing.join(", ")}`);
    }
    const overrides = args.overrides
      ? parseOverrides(readFileSync(args.overrides, "utf8"))
      : undefined;
    const { createPrismaClient } = await import(
      "../task-store/src/prisma-client.ts"
    );
    const prisma = createPrismaClient(dbUrl as string);
    try {
      const report = await runBackfill({
        store: createPrismaBackfillStore(prisma),
        resolve: createHttpResolver({
          apiUrl: apiUrl as string,
          apiKey: apiKey as string,
        }),
        overrides,
        dryRun: args.dryRun,
      });
      console.log(formatReport(report));
    } finally {
      await prisma.$disconnect();
    }
    process.exit(0);
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
