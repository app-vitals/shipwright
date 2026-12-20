/**
 * mcp-server/src/config.ts
 *
 * Pure upstream configuration loader. Reads the task-store and metrics URLs
 * and credentials from an env-like record. Error messages name variables only —
 * never their values.
 *
 * The metrics pair is optional for now: the chart and preview stack do not
 * supply it yet (chart values land with readonly-mcp-server 9.1), so requiring
 * it would crash-loop every mcpServer.enabled=true install. Both unset means
 * metrics is not configured; exactly one set is a ConfigError naming the other.
 */

export const REQUIRED_UPSTREAM_VARS = [
  "SHIPWRIGHT_TASK_STORE_URL",
  "SHIPWRIGHT_TASK_STORE_TOKEN",
] as const;

export const METRICS_UPSTREAM_VARS = [
  "SHIPWRIGHT_METRICS_URL",
  "SHIPWRIGHT_METRICS_API_KEY",
] as const;

export interface UpstreamEndpoint {
  baseUrl: string;
  token: string;
}

export interface UpstreamConfig {
  taskStore: UpstreamEndpoint;
  /** Undefined when neither metrics variable is set. */
  metrics?: UpstreamEndpoint;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export function loadConfig(
  env: Record<string, string | undefined>,
): UpstreamConfig {
  const get = (name: string) => env[name]?.trim() || undefined;

  const metricsSet = METRICS_UPSTREAM_VARS.some((n) => get(n));
  const missing = [
    ...REQUIRED_UPSTREAM_VARS,
    ...(metricsSet ? METRICS_UPSTREAM_VARS : []),
  ].filter((n) => !get(n));
  if (missing.length > 0) {
    throw new ConfigError(
      `Missing required upstream configuration: ${missing.join(", ")} must be set.`,
    );
  }

  const urlVars = [
    "SHIPWRIGHT_TASK_STORE_URL",
    ...(metricsSet ? (["SHIPWRIGHT_METRICS_URL"] as const) : []),
  ];
  for (const name of urlVars) {
    if (!URL.canParse(get(name) as string)) {
      throw new ConfigError(`${name} must be a valid absolute URL.`);
    }
  }

  return {
    taskStore: {
      baseUrl: get("SHIPWRIGHT_TASK_STORE_URL") as string,
      token: get("SHIPWRIGHT_TASK_STORE_TOKEN") as string,
    },
    ...(metricsSet && {
      metrics: {
        baseUrl: get("SHIPWRIGHT_METRICS_URL") as string,
        token: get("SHIPWRIGHT_METRICS_API_KEY") as string,
      },
    }),
  };
}

export const EXTRA_REDIRECT_URIS_VAR =
  "SHIPWRIGHT_MCP_SERVER_EXTRA_REDIRECT_URIS";

/**
 * Optional comma-separated extra OAuth redirect URIs (exact match, https only,
 * no userinfo or fragment). Errors name the variable, never its value.
 */
export function loadExtraRedirectUris(
  env: Record<string, string | undefined>,
): string[] {
  const raw = env[EXTRA_REDIRECT_URIS_VAR]?.trim();
  if (!raw) return [];
  const uris = raw
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);
  for (const uri of uris) {
    const ok =
      URL.canParse(uri) &&
      (() => {
        const u = new URL(uri);
        return u.protocol === "https:" && !u.username && !u.password && !u.hash;
      })() &&
      !uri.includes("#");
    if (!ok) {
      throw new ConfigError(
        `${EXTRA_REDIRECT_URIS_VAR} must be a comma-separated list of absolute https URLs without credentials or fragments.`,
      );
    }
  }
  return uris;
}

export const ADMIN_ALLOWED_EMAILS_VAR = "SHIPWRIGHT_ADMIN_ALLOWED_EMAILS";

/**
 * Admin allow list (comma-separated emails, shared with the admin service).
 * Trimmed, lowercased, empty entries dropped. Required when OAuth is on: an
 * empty list would let no refresh token through, so it is refused at startup.
 * Errors name the variable only; the list is never logged or echoed.
 */
export function loadAdminAllowedEmails(
  env: Record<string, string | undefined>,
): string[] {
  const emails = (env[ADMIN_ALLOWED_EMAILS_VAR] ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (emails.length === 0) {
    throw new ConfigError(
      `${ADMIN_ALLOWED_EMAILS_VAR} must be set to a non-empty comma-separated list when OAuth is enabled.`,
    );
  }
  return emails;
}
