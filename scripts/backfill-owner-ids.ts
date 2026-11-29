/**
 * scripts/backfill-owner-ids.ts
 *
 * Operator script (ACM-3.1, ACM-8.1): map the email `owner` on Session rows to
 * the principal columns `ownerId` / `ownerType`. Sessions are the only table
 * touched: task and document owners are being retired.
 *
 * - The email is resolved through the platform principal lookup
 *   (GET /principals/by-email on the admin API, ACM-1.1; admin key required),
 *   case-insensitively. An overrides file maps hand-matched emails and wins
 *   over the lookup.
 * - Emails that resolve to nothing stay NULL and are listed with row counts
 *   (this is the whole point of --dry-run).
 * - Apply only touches rows whose `ownerId` is still NULL, so it is
 *   idempotent and never overwrites a principal set by a write path.
 * - The email `owner` column is never modified.
 * - --verify is read-only. It lists rows with an email and no id (grouped by
 *   email), ids whose principal (looked up by the owner email) differs from
 *   the stored id, and id/type mismatches. Emails present in the overrides
 *   file are accepted hand matches and are excluded from the principal check.
 *   It exits non-zero when anything unaccepted is listed.
 *
 * Usage: bun scripts/backfill-owner-ids.ts [--dry-run | --verify] [--overrides <file.json>]
 * Env:   DATABASE_URL_SHIPWRIGHT_TASK_STORE  (task-store Postgres)
 *        SHIPWRIGHT_API_URL, SHIPWRIGHT_ADMIN_API_KEY  (admin API, principal lookup)
 *
 * Overrides file: {"<email>": {"id": "<AccountMember.id | Agent.id>", "type": "user" | "agent"}}
 */

import { readFileSync } from "node:fs";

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

/** A distinct (owner, ownerId, ownerType) combination on rows that carry a principal. */
export interface OwnerPairRow {
  owner: string | null;
  ownerId: string | null;
  ownerType: string | null;
  count: number;
}

export interface BackfillStore {
  /** Distinct non-null owners (with row counts) on sessions whose ownerId is still NULL. */
  pendingOwners(): Promise<PendingOwner[]>;
  /** Sessions with a NULL owner (never backfillable). */
  nullOwnerCount(): Promise<number>;
  /** Sets ownerId/ownerType where owner = value AND ownerId IS NULL; returns rows changed. */
  apply(owner: string, principal: Principal): Promise<number>;
  /** Distinct combinations on sessions with an ownerId or ownerType set (read only). */
  ownerPairs(): Promise<OwnerPairRow[]>;
}

export interface BackfillReport {
  dryRun: boolean;
  /** Rows written (always 0 on --dry-run). */
  updated: number;
  /** Rows that map to a principal (what apply would write). */
  wouldUpdate: number;
  nullOwnerRows: number;
  unmapped: PendingOwner[];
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

/** Memoized lookup: overrides first, then the resolver, once per normalized email. */
function makeLookup(
  resolve: OwnerResolver,
  overrides?: Map<string, Principal>,
): (owner: string) => Promise<Principal | null> {
  const cache = new Map<string, Principal | null>();
  return async (owner) => {
    const key = normalizeOwner(owner);
    if (cache.has(key)) return cache.get(key) ?? null;
    const found = overrides?.get(key) ?? (await resolve(key));
    cache.set(key, found);
    return found;
  };
}

export async function runBackfill(
  opts: RunBackfillOptions,
): Promise<BackfillReport> {
  const lookup = makeLookup(opts.resolve, opts.overrides);
  const report: BackfillReport = {
    dryRun: opts.dryRun,
    updated: 0,
    wouldUpdate: 0,
    nullOwnerRows: await opts.store.nullOwnerCount(),
    unmapped: [],
  };
  for (const pending of await opts.store.pendingOwners()) {
    const principal = await lookup(pending.owner);
    if (!principal) {
      report.unmapped.push(pending);
      continue;
    }
    report.wouldUpdate += pending.count;
    if (!opts.dryRun) {
      report.updated += await opts.store.apply(pending.owner, principal);
    }
  }
  report.unmapped.sort(
    (a, b) => b.count - a.count || a.owner.localeCompare(b.owner),
  );
  return report;
}

export function formatReport(r: BackfillReport): string {
  const lines: string[] = [
    r.dryRun
      ? "DRY RUN: nothing written."
      : "Applied (idempotent; unmapped owners left NULL).",
    `Session: ${r.dryRun ? `${r.wouldUpdate} rows would be updated` : `${r.updated} rows updated`}, ${r.nullOwnerRows} rows with no owner`,
  ];
  const unmappedRows = r.unmapped.reduce((n, u) => n + u.count, 0);
  lines.push(
    `  unmapped owners: ${r.unmapped.length} distinct, ${unmappedRows} rows`,
  );
  for (const u of r.unmapped) lines.push(`    ${u.owner}  (${u.count} rows)`);
  return lines.join("\n");
}

export interface PrincipalMismatch {
  owner: string;
  ownerId: string;
  /** Id the owner email resolves to now, null when it resolves to nothing. */
  expectedId: string | null;
  count: number;
}

export interface TypeMismatch {
  owner: string | null;
  ownerId: string | null;
  ownerType: string | null;
  reason: string;
  count: number;
}

export interface VerifyReport {
  /** Rows with an email and no id, grouped by email. */
  missingId: PendingOwner[];
  principalMismatches: PrincipalMismatch[];
  typeMismatches: TypeMismatch[];
  /** True when nothing unaccepted is listed. */
  ok: boolean;
}

/** Read-only consistency check of Session.owner / ownerId / ownerType. */
export async function runVerify(opts: {
  store: BackfillStore;
  resolve: OwnerResolver;
  overrides?: Map<string, Principal>;
}): Promise<VerifyReport> {
  const lookup = makeLookup(opts.resolve);
  const missingId = (await opts.store.pendingOwners()).sort(
    (a, b) => b.count - a.count || a.owner.localeCompare(b.owner),
  );
  const principalMismatches: PrincipalMismatch[] = [];
  const typeMismatches: TypeMismatch[] = [];
  for (const row of await opts.store.ownerPairs()) {
    const typeOk = row.ownerType === null || isPrincipalType(row.ownerType);
    if (row.ownerId === null || row.ownerType === null || !typeOk) {
      typeMismatches.push({
        owner: row.owner,
        ownerId: row.ownerId,
        ownerType: row.ownerType,
        reason:
          row.ownerId === null
            ? "ownerType set without ownerId"
            : row.ownerType === null
              ? "ownerId set without ownerType"
              : "ownerType is not user or agent",
        count: row.count,
      });
      continue;
    }
    if (row.owner === null) continue; // principal without an email: nothing to compare
    if (opts.overrides?.has(normalizeOwner(row.owner))) continue; // accepted hand match
    const p = await lookup(row.owner);
    if (!p || p.id !== row.ownerId) {
      principalMismatches.push({
        owner: row.owner,
        ownerId: row.ownerId,
        expectedId: p?.id ?? null,
        count: row.count,
      });
    } else if (p.type !== row.ownerType) {
      typeMismatches.push({
        owner: row.owner,
        ownerId: row.ownerId,
        ownerType: row.ownerType,
        reason: `ownerType differs from the principal's type (${p.type})`,
        count: row.count,
      });
    }
  }
  return {
    missingId,
    principalMismatches,
    typeMismatches,
    ok:
      missingId.length === 0 &&
      principalMismatches.length === 0 &&
      typeMismatches.length === 0,
  };
}

export function formatVerifyReport(r: VerifyReport): string {
  const lines = ["VERIFY (read only): nothing written."];
  lines.push(`Email with no id: ${r.missingId.length} distinct`);
  for (const u of r.missingId) lines.push(`  ${u.owner}  (${u.count} rows)`);
  lines.push(
    `Id differs from the principal for the owner email: ${r.principalMismatches.length}`,
  );
  for (const m of r.principalMismatches) {
    lines.push(
      `  ${m.owner}  id=${m.ownerId} expected=${m.expectedId ?? "none"}  (${m.count} rows)`,
    );
  }
  lines.push(`id/type mismatches: ${r.typeMismatches.length}`);
  for (const m of r.typeMismatches) {
    lines.push(
      `  ${m.owner ?? "(no owner)"}  id=${m.ownerId ?? "null"} type=${m.ownerType ?? "null"}: ${m.reason}  (${m.count} rows)`,
    );
  }
  lines.push(r.ok ? "OK" : "FAILED: unaccepted differences listed above");
  return lines.join("\n");
}

export interface CliArgs {
  dryRun: boolean;
  verify: boolean;
  overrides: string | null;
}

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    dryRun: false,
    verify: false,
    overrides: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--verify") args.verify = true;
    else if (a === "--overrides") {
      const v = argv[++i];
      if (!v) throw new Error("--overrides requires a path");
      args.overrides = v;
    } else throw new Error(`unknown argument: ${a}`);
  }
  if (args.verify && args.dryRun) {
    throw new Error("--verify and --dry-run are mutually exclusive");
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

/** Postgres store over the Session table only. */
export function createPrismaBackfillStore(db: RawSqlClient): BackfillStore {
  return {
    async pendingOwners() {
      const rows = await db.$queryRawUnsafe<
        Array<{ owner: string; count: number }>
      >(
        `SELECT "owner", count(*)::int AS count FROM "Session" WHERE "owner" IS NOT NULL AND "ownerId" IS NULL GROUP BY "owner"`,
      );
      return rows.map((r) => ({ owner: r.owner, count: r.count }));
    },
    async nullOwnerCount() {
      const rows = await db.$queryRawUnsafe<Array<{ count: number }>>(
        `SELECT count(*)::int AS count FROM "Session" WHERE "owner" IS NULL`,
      );
      return rows[0]?.count ?? 0;
    },
    apply(owner, principal) {
      return db.$executeRawUnsafe(
        `UPDATE "Session" SET "ownerId" = $1, "ownerType" = $2 WHERE "owner" = $3 AND "ownerId" IS NULL`,
        principal.id,
        principal.type,
        owner,
      );
    },
    async ownerPairs() {
      return db.$queryRawUnsafe<OwnerPairRow[]>(
        `SELECT "owner", "ownerId", "ownerType", count(*)::int AS count FROM "Session" WHERE "ownerId" IS NOT NULL OR "ownerType" IS NOT NULL GROUP BY "owner", "ownerId", "ownerType"`,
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
      const store = createPrismaBackfillStore(prisma);
      const resolve = createHttpResolver({
        apiUrl: apiUrl as string,
        apiKey: apiKey as string,
      });
      if (args.verify) {
        const report = await runVerify({ store, resolve, overrides });
        console.log(formatVerifyReport(report));
        await prisma.$disconnect();
        process.exit(report.ok ? 0 : 1);
      }
      const report = await runBackfill({
        store,
        resolve,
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
