/**
 * upstream-reader.ts
 * GET-only readers for the upstream services the read-only MCP server fronts.
 *
 * The only public method is `get(path, query)`: method is always GET, auth is a
 * bearer header. Failures become `UpstreamError`, whose message names the
 * upstream and status only — never the token, headers, URL/host, upstream body
 * or underlying network error text.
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
    } catch {
      throw new UpstreamError(
        this.upstream,
        `${this.upstream} upstream request failed (network error)`,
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
