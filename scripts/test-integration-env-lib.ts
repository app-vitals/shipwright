/**
 * Pure helpers for `bun run test:integration:env` (scripts/test-integration-env.ts):
 * derive the scratch database names and connection URLs from a single DATABASE_URL.
 * No I/O — the runner owns database creation, migration, the test run and cleanup.
 */

/** Postgres truncates identifiers longer than 63 bytes. */
const DB_NAME_MAX = 63;

/** Stable FNV-1a hash, base36, used to keep truncated names unique. */
function shortHash(s: string): string {
  let h = 0x811c9dc5;
  for (const ch of s) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

/** Random per-run id, 8 chars of [a-z0-9], so concurrent runs get distinct databases. */
export function generateRunId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  // 256 % 36 != 0: the slight modulo bias is irrelevant for a uniqueness id.
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

/** Database name from a connection URL path; undefined when the URL has none. */
export function baseDatabaseName(databaseUrl: string): string | undefined {
  const raw = decodeURIComponent(
    new URL(databaseUrl).pathname.replace(/^\//, ""),
  );
  return raw === "" ? undefined : raw;
}

/**
 * Derive `<base>_<suffix>`, sanitized to [a-z0-9_] and capped at 63 chars.
 * Different bases always yield different names (a hash of the original base
 * is appended whenever truncation or sanitizing could make two collide).
 */
export function derivedDatabaseName(base: string, suffix: string): string {
  const slug = base.toLowerCase().replace(/[^a-z0-9_]+/g, "_") || "x";
  const tail = `_${suffix}`;
  const full = `${slug}${tail}`;
  if (full.length <= DB_NAME_MAX && slug === base) return full;
  const hash = shortHash(base);
  const keep = DB_NAME_MAX - tail.length - hash.length - 1;
  return `${slug.slice(0, keep)}_${hash}${tail}`;
}

/** Point a URL at `db`, keeping credentials, host, port and query string. */
export function urlForDatabase(databaseUrl: string, db: string): string {
  const u = new URL(databaseUrl);
  u.pathname = `/${encodeURIComponent(db)}`;
  return u.toString();
}

/** Same as `urlForDatabase`, with the query string replaced by `params`. */
export function urlWithParams(
  databaseUrl: string,
  db: string,
  params: Record<string, string>,
): string {
  const u = new URL(urlForDatabase(databaseUrl, db));
  u.search = new URLSearchParams(params).toString();
  return u.toString();
}

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export interface IntegrationEnv {
  adminDb: string;
  taskStoreDb: string;
  /** Variables passed to `prisma migrate deploy` (the non-_TEST names). */
  migrate: { admin: string; taskStore: string };
  /** Variables the integration tests read (see .github/workflows/ci.yml). */
  testEnv: Record<string, string>;
}

/**
 * Build the database names and environment from `databaseUrl`. Throws a
 * message that never contains the URL itself. `runId` makes the names unique
 * per run (default: random); it must be [a-z0-9]+.
 */
export function buildIntegrationEnv(
  databaseUrl: string | undefined,
  runId: string = generateRunId(),
): IntegrationEnv {
  if (!databaseUrl?.trim()) throw new Error("DATABASE_URL is not set");
  let base: string | undefined;
  try {
    base = baseDatabaseName(databaseUrl.trim());
  } catch {
    throw new Error("DATABASE_URL is not a valid URL");
  }
  if (!base)
    throw new Error(
      "DATABASE_URL must name a scratch database (no database in path)",
    );
  const url = databaseUrl.trim();
  const adminDb = derivedDatabaseName(base, `admin_${runId}`);
  const taskStoreDb = derivedDatabaseName(base, `ts_${runId}`);
  // Admin's pg.Pool takes no connection_limit/pool_timeout; task-store's does (see ci.yml).
  const adminUrl = urlWithParams(url, adminDb, {});
  const taskStoreUrl = urlWithParams(url, taskStoreDb, {});
  const taskStoreTestUrl = urlWithParams(url, taskStoreDb, {
    connection_limit: "5",
    pool_timeout: "20",
  });
  return {
    adminDb,
    taskStoreDb,
    migrate: { admin: adminUrl, taskStore: taskStoreUrl },
    testEnv: {
      DATABASE_URL_ADMIN_TEST: adminUrl,
      DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST: taskStoreTestUrl,
      DATABASE_URL_SHIPWRIGHT_ADMIN: adminUrl,
      DATABASE_URL_SHIPWRIGHT_TASK_STORE: taskStoreUrl,
    },
  };
}

/** The `bun test` command: the integration files plus any extra arguments. */
export function buildTestCommand(extraArgs: readonly string[]): string[] {
  return ["bun", "test", ".integration.test.ts", ...extraArgs];
}
