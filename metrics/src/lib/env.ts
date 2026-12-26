import { existsSync, readFileSync } from "node:fs";

const DEFAULT_ENV_PATH = `${process.env.HOME}/.shipwright/.env`;

/**
 * Load a .env file into process.env if key vars are missing.
 * Safe to call unconditionally — skips if vars already set (e.g. via cron pre-load).
 * Override default path with SHIPWRIGHT_ENV_FILE env var.
 */
export function loadEnv(
  path = process.env.SHIPWRIGHT_ENV_FILE ?? DEFAULT_ENV_PATH,
): void {
  if (!existsSync(path)) return;
  const text = readFileSync(path, "utf8");
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed
      .slice(eq + 1)
      .trim()
      .replace(/^(['"])(.*)\1$/, "$2");
    if (key && !process.env[key]) process.env[key] = val;
  }
}

/**
 * Fail-fast guard for required environment variables.
 * Throws with a clear error listing ALL missing vars so the operator knows exactly
 * what to set before the service can start.
 *
 * @param required - list of env var names that must be non-empty strings
 * @throws Error if any required vars are missing or empty
 */
export function validateRequiredEnv(required: string[]): void {
  const missing = required.filter((k) => !process.env[k]);
  if (missing.length === 0) return;
  throw new Error(
    `Missing required environment variables: ${missing.join(", ")}\nSet them in your .env file or environment before starting the service.`,
  );
}

/**
 * Warn when a removed env var is still set, so the operator learns why its
 * callers now get 401. Never prints the value.
 */
export function warnRemovedEnvVars(
  env: Record<string, string | undefined>,
  warn: (message: string) => void,
): void {
  if (!env.METRICS_DASHBOARD_TOKEN) return;
  warn(
    "[metrics-api] METRICS_DASHBOARD_TOKEN is set but no longer supported: a request that sends it gets 401. Give each caller its own METRICS_API_KEYS entry (name:token:*), then unset METRICS_DASHBOARD_TOKEN.",
  );
}

/**
 * Check if public mode is enabled for metrics.
 * Reads SHIPWRIGHT_METRICS_PUBLIC_MODE — true if the value is "true" or "1", false otherwise.
 */
export function getPublicMode(): boolean {
  const val = process.env.SHIPWRIGHT_METRICS_PUBLIC_MODE;
  return val === "true" || val === "1";
}

/**
 * Check if the Quality dashboard tab is enabled.
 * Reads SHIPWRIGHT_METRICS_QUALITY_TAB_ENABLED — true if the value is "true" or "1", false otherwise.
 * Read once at startup (server.ts) and passed through MetricsDeps.
 */
export function getQualityTabEnabled(): boolean {
  const val = process.env.SHIPWRIGHT_METRICS_QUALITY_TAB_ENABLED;
  return val === "true" || val === "1";
}

/**
 * Get the public repository for metrics.
 * Reads SHIPWRIGHT_METRICS_PUBLIC_REPO — returns the string or undefined.
 */
export function getPublicRepo(): string | undefined {
  return process.env.SHIPWRIGHT_METRICS_PUBLIC_REPO || undefined;
}

/**
 * Validate that PUBLIC_REPO is set when PUBLIC_MODE=true.
 * Throws if PUBLIC_MODE=true but PUBLIC_REPO is missing.
 */
export function validatePublicModeEnv(): void {
  if (!getPublicMode()) return;
  if (!getPublicRepo()) {
    throw new Error(
      "Missing required environment variables: SHIPWRIGHT_METRICS_PUBLIC_REPO\nSet them in your .env file or environment before starting the service.",
    );
  }
}

/** Default retention (ms) for the metrics read cache. */
export const DEFAULT_CACHE_TTL_MS = 60_000;

/**
 * Read SHIPWRIGHT_METRICS_CACHE_TTL_MS — post-resolution retention (ms) for
 * the metrics read cache. Unset/empty → 60000. 0 → no retention (concurrent
 * reads still share one in-flight fetch). Throws on anything that is not a
 * non-negative integer so a typo fails startup instead of silently changing
 * caching behaviour.
 */
export function getCacheTtlMs(): number {
  const raw = process.env.SHIPWRIGHT_METRICS_CACHE_TTL_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_CACHE_TTL_MS;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
    throw new Error(
      `Invalid SHIPWRIGHT_METRICS_CACHE_TTL_MS: "${raw}" — must be a non-negative integer number of milliseconds (0 disables retention; default ${DEFAULT_CACHE_TTL_MS}).`,
    );
  }
  return Number(trimmed);
}

/**
 * Read METRICS_TASK_STORE_ACCOUNT_ID — the account the metrics service's
 * task-store token reads, sent as `?accountId=` on every task-store call that
 * names no account of its own (an admin token otherwise reads every account).
 * Unset, blank or the literal `all` means all accounts, chosen on purpose.
 * The service only reads, so no write ever depends on a fallback account.
 */
export function getTaskStoreAccountId(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const v = (env.METRICS_TASK_STORE_ACCOUNT_ID ?? "").trim();
  return v === "" || v === "all" ? undefined : v;
}
