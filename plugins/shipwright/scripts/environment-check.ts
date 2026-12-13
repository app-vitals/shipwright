/**
 * plugins/shipwright/scripts/environment-check.ts
 *
 * Deterministic helpers for the dev-task Step 8 `environment-integration`
 * pre-ship check (references/dev-task/pre-ship-checks.md).
 *
 * CLI:
 *   environment-check.ts db-name <taskId>   -> task-scoped database name
 *   environment-check.ts task-url <db>      -> $DATABASE_URL pointed at <db> (query kept)
 *   environment-check.ts detect             -> JSON of injected services (from env)
 *   environment-check.ts outcome <outcome>  -> JSON body fields for /verification-checks
 *   environment-check.ts create-db <db>     -> CREATE DATABASE on the $DATABASE_URL server (Bun SQL, no psql)
 *   environment-check.ts drop-db <db>       -> DROP DATABASE IF EXISTS ... WITH (FORCE); idempotent
 */

import { SQL } from "bun";

export const CHECK_NAME = "environment-integration";
const DB_NAME_MAX = 63; // Postgres identifier limit

/** Stable FNV-1a hash, base36, used to keep truncated names unique. */
function shortHash(s: string): string {
  let h = 0x811c9dc5;
  for (const ch of s) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

/** Task-scoped database name: `task_` + id sanitized to [a-z0-9_], capped at 63 chars. */
export function taskDatabaseName(taskId: string): string {
  const slug = taskId.toLowerCase().replace(/[^a-z0-9]+/g, "_") || "x";
  const full = `task_${slug}`;
  if (full.length <= DB_NAME_MAX) return full;
  const hash = shortHash(taskId);
  return `${full.slice(0, DB_NAME_MAX - hash.length - 1)}_${hash}`;
}

/**
 * Point a database URL at `db`, keeping credentials, host, port and the query
 * string (e.g. `?sslmode=require`). Works when the URL has no database path.
 */
export function taskDatabaseUrl(adminUrl: string, db: string): string {
  const u = new URL(adminUrl);
  u.pathname = `/${encodeURIComponent(db)}`;
  return u.toString();
}

/** Quote a Postgres identifier: wrap in double quotes, doubling embedded ones. */
export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function createDatabaseSql(db: string): string {
  return `CREATE DATABASE ${quoteIdent(db)}`;
}

export function dropDatabaseSql(db: string): string {
  return `DROP DATABASE IF EXISTS ${quoteIdent(db)} WITH (FORCE)`;
}

/**
 * Run one statement against the server in `adminUrl`. Returns 0 on success,
 * 1 on any failure. Prints only a generic message: driver errors can echo the
 * connection string or password, so they are never forwarded.
 */
export async function runAdminStatement(
  adminUrl: string | undefined,
  statement: string,
  label: string,
): Promise<number> {
  if (!adminUrl?.trim()) {
    console.error(`${label}: DATABASE_URL is not set`);
    return 1;
  }
  let sql: SQL | undefined;
  try {
    sql = new SQL(adminUrl.trim());
    await sql.unsafe(statement);
    return 0;
  } catch {
    console.error(`${label}: statement failed`);
    return 1;
  } finally {
    await sql?.close().catch(() => {});
  }
}

export interface DetectedService {
  name: string;
  host: string;
  port: number;
}

export interface DetectedServices {
  services: DetectedService[];
  databaseUrl: string | null;
  redisUrl: string | null;
  hasServices: boolean;
}

/** Detect injected `<SERVICE>_HOST`/`_PORT` pairs plus `DATABASE_URL`/`REDIS_URL`. */
export function detectServices(
  env: Record<string, string | undefined>,
): DetectedServices {
  const services: DetectedService[] = [];
  for (const [key, host] of Object.entries(env)) {
    const m = /^([A-Z][A-Z0-9_]*)_HOST$/.exec(key);
    if (!m || !host) continue;
    const port = Number(env[`${m[1]}_PORT`]);
    if (!Number.isInteger(port) || port <= 0) continue;
    services.push({ name: m[1].toLowerCase(), host, port });
  }
  const databaseUrl = env.DATABASE_URL?.trim() || null;
  const redisUrl = env.REDIS_URL?.trim() || null;
  return {
    services,
    databaseUrl,
    redisUrl,
    hasServices: services.length > 0 || !!databaseUrl || !!redisUrl,
  };
}

export type EnvironmentOutcome =
  | "passed"
  | "failed"
  | "no_services"
  | "no_integration_layer"
  | "not_ready"
  | "create_failed"
  | "over_budget"
  | "missing_credential";

export interface EnvironmentCheckRecord {
  checkName: typeof CHECK_NAME;
  status: "ran_passed" | "ran_failed" | "skipped" | "timed_out";
  reasonCategory?:
    | "not_configured"
    | "missing_dependency"
    | "check_timeout"
    | "missing_secret";
}

/** Map an outcome to the status/reasonCategory pair; `failed` never has a reasonCategory. */
export function outcomeRecord(o: EnvironmentOutcome): EnvironmentCheckRecord {
  const base = { checkName: CHECK_NAME } as const;
  switch (o) {
    case "passed":
      return { ...base, status: "ran_passed" };
    case "failed":
      return { ...base, status: "ran_failed" };
    case "no_services":
    case "no_integration_layer":
      return { ...base, status: "skipped", reasonCategory: "not_configured" };
    case "not_ready":
    case "create_failed":
      return {
        ...base,
        status: "skipped",
        reasonCategory: "missing_dependency",
      };
    case "over_budget":
      return { ...base, status: "timed_out", reasonCategory: "check_timeout" };
    case "missing_credential":
      return { ...base, status: "skipped", reasonCategory: "missing_secret" };
  }
}

if (import.meta.main) {
  const [cmd, arg] = process.argv.slice(2);
  if ((cmd === "create-db" || cmd === "drop-db") && arg) {
    const stmt = cmd === "create-db" ? createDatabaseSql(arg) : dropDatabaseSql(arg);
    process.exit(await runAdminStatement(process.env.DATABASE_URL, stmt, cmd));
  } else if (cmd === "db-name" && arg) {
    console.log(taskDatabaseName(arg));
  } else if (cmd === "task-url" && arg) {
    const url = process.env.DATABASE_URL?.trim();
    if (!url) {
      console.error("task-url: DATABASE_URL is not set");
      process.exit(1);
    }
    console.log(taskDatabaseUrl(url, arg));
  } else if (cmd === "detect") {
    // Never print DATABASE_URL/REDIS_URL: they carry credentials.
    const d = detectServices(process.env);
    console.log(
      JSON.stringify({
        services: d.services,
        hasDatabaseUrl: !!d.databaseUrl,
        hasRedisUrl: !!d.redisUrl,
        hasServices: d.hasServices,
      }),
    );
  } else if (cmd === "outcome" && arg) {
    console.log(JSON.stringify(outcomeRecord(arg as EnvironmentOutcome)));
  } else {
    console.error(
      "usage: environment-check.ts db-name <id> | task-url <db> | create-db <db> | drop-db <db> | detect | outcome <outcome>",
    );
    process.exit(2);
  }
}
