/**
 * Single source of truth for reading the task-store connection settings
 * (SHIPWRIGHT_TASK_STORE_URL / SHIPWRIGHT_TASK_STORE_TOKEN) and building the
 * Bearer auth headers. Every task-store caller under agent/src/coding resolves
 * its config here rather than re-deriving the trimmed URL / header itself.
 */

export interface TaskStoreConfig {
  /** Trimmed URL with any trailing slash removed; "" when unset. */
  baseUrl: string;
  /** Trimmed token; "" when unset. */
  token: string;
  /** Authorization Bearer + Content-Type: application/json. */
  headers: { Authorization: string; "Content-Type": string };
  /** Authorization header only (for callers that send no body / content type). */
  authHeaders: { Authorization: string };
  /** True when both the URL and the token are non-empty. */
  configured: boolean;
}

export function resolveTaskStoreConfig(
  env: Record<string, string | undefined> = process.env,
): TaskStoreConfig {
  const baseUrl = (env.SHIPWRIGHT_TASK_STORE_URL ?? "")
    .trim()
    .replace(/\/$/, "");
  const token = (env.SHIPWRIGHT_TASK_STORE_TOKEN ?? "").trim();
  const authorization = `Bearer ${token}`;
  return {
    baseUrl,
    token,
    headers: {
      Authorization: authorization,
      "Content-Type": "application/json",
    },
    authHeaders: { Authorization: authorization },
    configured: baseUrl !== "" && token !== "",
  };
}
