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
 * The chat pair (admin URL + chat key) follows the same both-or-neither rule.
 */

export const REQUIRED_UPSTREAM_VARS = [
  "SHIPWRIGHT_TASK_STORE_URL",
  "SHIPWRIGHT_TASK_STORE_TOKEN",
] as const;

export const METRICS_UPSTREAM_VARS = [
  "SHIPWRIGHT_METRICS_URL",
  "SHIPWRIGHT_METRICS_API_KEY",
] as const;

/**
 * Admin chat API (the MCP server's chat tools): both set or neither. Neither
 * means chat is off and no chat tool is listed; exactly one is a ConfigError.
 */
export const CHAT_UPSTREAM_VARS = [
  "SHIPWRIGHT_MCP_SERVER_ADMIN_URL",
  "SHIPWRIGHT_MCP_SERVER_CHAT_KEY",
] as const;

export interface UpstreamEndpoint {
  baseUrl: string;
  token: string;
}

export interface UpstreamConfig {
  taskStore: UpstreamEndpoint;
  /** Undefined when neither metrics variable is set. */
  metrics?: UpstreamEndpoint;
  /** Admin URL + chat key; undefined when chat is not configured. */
  chat?: UpstreamEndpoint;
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

  const chat = loadChatConfig(env);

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
    ...(chat && { chat }),
  };
}

/**
 * Chat config: undefined when both chat variables are unset or blank; a
 * ConfigError naming the missing one when only one is set, or naming the URL
 * variable when it is not an absolute http(s) URL. Never echoes a value.
 */
export function loadChatConfig(
  env: Record<string, string | undefined>,
): UpstreamEndpoint | undefined {
  const [urlVar, keyVar] = CHAT_UPSTREAM_VARS;
  const baseUrl = env[urlVar]?.trim() || undefined;
  const token = env[keyVar]?.trim() || undefined;
  if (!baseUrl && !token) return undefined;
  if (!baseUrl || !token) {
    const missing = baseUrl ? keyVar : urlVar;
    throw new ConfigError(
      `Chat is partly configured: ${missing} must be set (set both ${urlVar} and ${keyVar}, or neither to turn chat off).`,
    );
  }
  const ok =
    URL.canParse(baseUrl) &&
    ["http:", "https:"].includes(new URL(baseUrl).protocol);
  if (!ok) {
    throw new ConfigError(`${urlVar} must be a valid absolute http(s) URL.`);
  }
  return { baseUrl, token };
}

export const CHAT_MAX_WAIT_VAR = "SHIPWRIGHT_MCP_SERVER_CHAT_MAX_WAIT_SECONDS";
export const DEFAULT_CHAT_MAX_WAIT_SECONDS = 45;
/** Highest allowed maximum wait: the idle timeout must stay under Bun's 255 s cap. */
export const CHAT_MAX_WAIT_CEILING_SECONDS = 180;
/** Idle-timeout headroom over the wait: one last poll plus the response. */
const IDLE_TIMEOUT_HEADROOM_SECONDS = 30;
/** Bun.serve's own ceiling for idleTimeout. */
const BUN_MAX_IDLE_TIMEOUT_SECONDS = 255;

/**
 * Longest wait a chat tool may hold a tool call open for a reply, in whole
 * seconds: default 45, 1 to 180. Anything else is a ConfigError naming the
 * variable. An operator lowers it to fit the edge timeout and the client's own
 * tool-call limit.
 */
export function loadChatMaxWaitSeconds(
  env: Record<string, string | undefined>,
): number {
  const raw = env[CHAT_MAX_WAIT_VAR]?.trim();
  if (!raw) return DEFAULT_CHAT_MAX_WAIT_SECONDS;
  const n = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(n) || n < 1 || n > CHAT_MAX_WAIT_CEILING_SECONDS) {
    throw new ConfigError(
      `${CHAT_MAX_WAIT_VAR} must be a whole number of seconds from 1 to ${CHAT_MAX_WAIT_CEILING_SECONDS}.`,
    );
  }
  return n;
}

/**
 * HTTP idle timeout for the server, in seconds: above the longest chat wait,
 * because the stateless transport sends nothing until a tool finishes and
 * Bun's default (10 s) would cut a waiting call.
 */
export function idleTimeoutSeconds(maxWaitSeconds: number): number {
  return Math.min(
    BUN_MAX_IDLE_TIMEOUT_SECONDS,
    Math.max(0, Math.ceil(maxWaitSeconds)) + IDLE_TIMEOUT_HEADROOM_SECONDS,
  );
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
  return loadRedirectUriList(env, EXTRA_REDIRECT_URIS_VAR);
}

export const CHAT_REDIRECT_URIS_VAR =
  "SHIPWRIGHT_MCP_SERVER_CHAT_REDIRECT_URIS";

/**
 * Optional comma-separated redirect URIs that may receive the chat grant,
 * beyond Claude's hosted callback and loopback (same rules as the extra list).
 * An address on the extra-redirect list alone never receives the grant; to
 * register at all it must also be on the extra list.
 */
export function loadChatRedirectUris(
  env: Record<string, string | undefined>,
): string[] {
  return loadRedirectUriList(env, CHAT_REDIRECT_URIS_VAR);
}

function loadRedirectUriList(
  env: Record<string, string | undefined>,
  name: string,
): string[] {
  const raw = env[name]?.trim();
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
        `${name} must be a comma-separated list of absolute https URLs without credentials or fragments.`,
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

export const CHAT_MAX_FILE_VAR = "SHIPWRIGHT_MCP_SERVER_CHAT_MAX_FILE_BYTES";
export const DEFAULT_CHAT_MAX_FILE_BYTES = 1_048_576;
/** Highest allowed maximum: the platform's own attachment limit (10 MB). */
export const CHAT_MAX_FILE_CEILING_BYTES = 10_485_760;

/**
 * Largest inline file chat_send accepts, in decoded bytes: default 1 MB, 1 to
 * 10 MB. Anything else is a ConfigError naming the variable.
 */
export function loadChatMaxFileBytes(
  env: Record<string, string | undefined>,
): number {
  const raw = env[CHAT_MAX_FILE_VAR]?.trim();
  if (!raw) return DEFAULT_CHAT_MAX_FILE_BYTES;
  const n = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(n) || n < 1 || n > CHAT_MAX_FILE_CEILING_BYTES) {
    throw new ConfigError(
      `${CHAT_MAX_FILE_VAR} must be a whole number of bytes from 1 to ${CHAT_MAX_FILE_CEILING_BYTES}.`,
    );
  }
  return n;
}

export const MEMBER_SIGN_IN_VAR = "SHIPWRIGHT_MCP_SERVER_MEMBER_SIGN_IN";

/**
 * Whether account owners and members may sign in over OAuth, limited to the
 * chat tools. Off when unset, blank or "false"; on only for "true"; anything
 * else is a ConfigError naming the variable (never the value).
 */
export function loadMemberSignIn(
  env: Record<string, string | undefined>,
): boolean {
  const raw = env[MEMBER_SIGN_IN_VAR]?.trim();
  if (!raw || raw === "false") return false;
  if (raw === "true") return true;
  throw new ConfigError(
    `${MEMBER_SIGN_IN_VAR} must be "true" or "false" (unset means false).`,
  );
}
