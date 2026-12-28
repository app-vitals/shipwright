/**
 * upstream/upstream-request.ts
 * Shared request plumbing for the MCP server's upstream clients: per-request
 * timeout, FIFO concurrency slots, safe error mapping and network-failure
 * logging. A helper, not a base class: the GET-only readers
 * (upstream-reader.ts) and the admin chat client (chat-client.ts) each call
 * it with their own fixed method, so neither inherits the other's surface.
 *
 * Failures become `UpstreamError`, whose message names the upstream and
 * status only (plus a sanitized network cause code or name) — never the
 * token, headers, URL/host, upstream body or underlying network error text.
 */

export type UpstreamName = "task-store" | "metrics" | "admin-chat";

export type QueryValue =
  | string
  | number
  | boolean
  | undefined
  | null
  | readonly (string | number | boolean)[];

export const DEFAULT_TIMEOUT_MS = 20_000;
export const DEFAULT_MAX_IN_FLIGHT = 3;

function positiveInt(raw: unknown, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** Timeout and in-flight limit: explicit value, else the env var, else the default. */
export function upstreamLimits(config: {
  timeoutMs?: number;
  maxInFlight?: number;
}): { timeoutMs: number; maxInFlight: number } {
  return {
    timeoutMs: positiveInt(
      config.timeoutMs ?? process.env.SHIPWRIGHT_MCP_SERVER_UPSTREAM_TIMEOUT_MS,
      DEFAULT_TIMEOUT_MS,
    ),
    maxInFlight: positiveInt(
      config.maxInFlight ??
        process.env.SHIPWRIGHT_MCP_SERVER_UPSTREAM_MAX_IN_FLIGHT,
      DEFAULT_MAX_IN_FLIGHT,
    ),
  };
}

/** One structured log entry per network failure. No host, query, header or token. */
export interface UpstreamFailureLog {
  event: "upstream_network_error";
  upstream: UpstreamName;
  path: string;
  cause: string;
}

const SAFE_CAUSE = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * Name the cause of a failed fetch: the error's `code` (or its `cause.code`),
 * else its `name`. Never the message, which can carry the URL.
 */
export function describeNetworkCause(err: unknown): string {
  const candidates: unknown[] = [];
  if (err && typeof err === "object") {
    const e = err as { code?: unknown; name?: unknown; cause?: unknown };
    const inner = e.cause as { code?: unknown } | undefined;
    candidates.push(e.code, inner?.code, e.name);
  }
  for (const c of candidates) {
    if (typeof c === "string" && SAFE_CAUSE.test(c)) return c;
  }
  return "UnknownError";
}

function defaultLogFailure(entry: UpstreamFailureLog): void {
  console.error(JSON.stringify(entry));
}

/** Tool-level error: safe to surface to the MCP caller. */
export class UpstreamError extends Error {
  readonly upstream: UpstreamName;
  /** HTTP status, or undefined for network / parse failures. */
  readonly status?: number;
  constructor(upstream: UpstreamName, message: string, status?: number) {
    super(message);
    this.name = "UpstreamError";
    this.upstream = upstream;
    this.status = status;
  }
}

/** FIFO concurrency slots: at most `max` callbacks run at once. */
export interface Slots {
  run<T>(fn: () => Promise<T>): Promise<T>;
}

export function createSlots(max: number): Slots {
  let inFlight = 0;
  const waiting: (() => void)[] = [];
  const acquire = async (): Promise<void> => {
    if (inFlight < max) {
      inFlight++;
      return;
    }
    // The releasing request hands its slot straight to the next waiter.
    await new Promise<void>((resolve) => waiting.push(resolve));
  };
  const release = (): void => {
    const next = waiting.shift();
    if (next) next();
    else inFlight--;
  };
  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      await acquire();
      try {
        return await fn();
      } finally {
        release();
      }
    },
  };
}

/** `baseUrl` (trailing slashes dropped) + `path` + query (arrays repeat; null/undefined skipped). */
export function buildUpstreamUrl(
  baseUrl: string,
  path: string,
  query: Record<string, QueryValue> = {},
): URL {
  const base = baseUrl.replace(/\/+$/, "");
  const url = new URL(base + (path.startsWith("/") ? path : `/${path}`));
  for (const [name, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const v of value) url.searchParams.append(name, String(v));
    } else {
      url.searchParams.append(name, String(value));
    }
  }
  return url;
}

export interface UpstreamRequest<T> {
  upstream: UpstreamName;
  url: URL;
  /** Method, headers, body, redirect. The signal is set here. */
  init: Omit<RequestInit, "signal">;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  logFailure?: (entry: UpstreamFailureLog) => void;
  /** Reads a 2xx response; defaults to JSON. A throw becomes "invalid JSON". */
  parse?: (response: Response) => Promise<T>;
  /**
   * Optional safe, readable detail for a non-2xx response, appended to the
   * status message. Must return text that is safe to show the MCP caller
   * (no token, host or raw body); a throw or undefined adds nothing.
   */
  describeFailure?: (response: Response) => Promise<string | undefined>;
}

const parseJson = async (response: Response): Promise<unknown> =>
  JSON.parse(await response.text());

/** Send one request with a timeout; map every failure to a safe UpstreamError. */
export async function sendUpstreamRequest<T = unknown>(
  req: UpstreamRequest<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new UpstreamError(
          req.upstream,
          `${req.upstream} upstream request timed out after ${req.timeoutMs} ms`,
        ),
      );
    }, req.timeoutMs);
  });
  // The race loser must never surface as an unhandled rejection.
  timedOut.catch(() => {});
  try {
    return await Promise.race([
      fetchAndParse(req, controller.signal),
      timedOut,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAndParse<T>(
  req: UpstreamRequest<T>,
  signal: AbortSignal,
): Promise<T> {
  const { upstream, url } = req;
  const fetchImpl = req.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(url.toString(), { ...req.init, signal });
  } catch (err) {
    const cause = describeNetworkCause(err);
    try {
      (req.logFailure ?? defaultLogFailure)({
        event: "upstream_network_error",
        upstream,
        path: url.pathname,
        cause,
      });
    } catch {
      // Logging must never mask the tool error.
    }
    throw new UpstreamError(
      upstream,
      `${upstream} upstream request failed (network error: ${cause})`,
    );
  }

  if (!response.ok) {
    let detail: string | undefined;
    try {
      detail = await req.describeFailure?.(response);
    } catch {
      detail = undefined;
    }
    throw new UpstreamError(
      upstream,
      `${upstream} upstream returned status ${response.status}${detail ? `: ${detail}` : ""}`,
      response.status,
    );
  }

  try {
    return await (req.parse ?? (parseJson as (r: Response) => Promise<T>))(
      response,
    );
  } catch {
    throw new UpstreamError(
      upstream,
      `${upstream} upstream returned invalid JSON (status ${response.status})`,
      response.status,
    );
  }
}
