/**
 * upstream-reader.ts
 * GET-only readers for the upstream services the read-only MCP server fronts.
 *
 * The only public method is `get(path, query)`: method is always GET, auth is a
 * bearer header. Failures become `UpstreamError`, whose message names the
 * upstream and status only (plus a sanitized network cause code or name) — never the
 * token, headers, URL/host, upstream body or underlying network error text.
 */

export type UpstreamName = "task-store" | "metrics";

export type QueryValue =
  | string
  | number
  | boolean
  | undefined
  | null
  | readonly (string | number | boolean)[];

export interface UpstreamReaderConfig {
  baseUrl: string;
  token: string;
  /** Injected fetch (defaults to the global). */
  fetchImpl?: typeof fetch;
  /** Injected failure logger (defaults to one JSON line on stderr). */
  logFailure?: (entry: UpstreamFailureLog) => void;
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

class UpstreamReader {
  constructor(
    private readonly upstream: UpstreamName,
    private readonly config: UpstreamReaderConfig,
  ) {}

  async get(
    path: string,
    query: Record<string, QueryValue> = {},
  ): Promise<unknown> {
    const fetchImpl = this.config.fetchImpl ?? fetch;
    const base = this.config.baseUrl.replace(/\/+$/, "");
    const url = new URL(base + (path.startsWith("/") ? path : `/${path}`));
    for (const [name, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const v of value) url.searchParams.append(name, String(v));
      } else {
        url.searchParams.append(name, String(value));
      }
    }

    let response: Response;
    try {
      response = await fetchImpl(url.toString(), {
        method: "GET",
        headers: {
          authorization: `Bearer ${this.config.token}`,
          accept: "application/json",
        },
      });
    } catch (err) {
      const cause = describeNetworkCause(err);
      try {
        (this.config.logFailure ?? defaultLogFailure)({
          event: "upstream_network_error",
          upstream: this.upstream,
          path: url.pathname,
          cause,
        });
      } catch {
        // Logging must never mask the tool error.
      }
      throw new UpstreamError(
        this.upstream,
        `${this.upstream} upstream request failed (network error: ${cause})`,
      );
    }

    if (!response.ok) {
      throw new UpstreamError(
        this.upstream,
        `${this.upstream} upstream returned status ${response.status}`,
        response.status,
      );
    }

    try {
      return JSON.parse(await response.text());
    } catch {
      throw new UpstreamError(
        this.upstream,
        `${this.upstream} upstream returned invalid JSON (status ${response.status})`,
        response.status,
      );
    }
  }
}

export class TaskStoreReader extends UpstreamReader {
  constructor(config: UpstreamReaderConfig) {
    super("task-store", config);
  }
}

export class MetricsReader extends UpstreamReader {
  constructor(config: UpstreamReaderConfig) {
    super("metrics", config);
  }
}
