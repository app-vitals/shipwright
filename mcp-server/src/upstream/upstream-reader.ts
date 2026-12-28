/**
 * upstream-reader.ts
 * GET-only readers for the upstream services the read-only MCP server fronts.
 *
 * The only public method is `get(path, query)`: method is always GET, auth is a
 * bearer header. Timeout, concurrency, error mapping and failure logging come
 * from the shared helper in upstream-request.ts. Failures become `UpstreamError`, whose message names the
 * upstream and status only (plus a sanitized network cause code or name) — never the
 * token, headers, URL/host, upstream body or underlying network error text.
 */

import {
  buildUpstreamUrl,
  createSlots,
  type QueryValue,
  type Slots,
  sendUpstreamRequest,
  type UpstreamFailureLog,
  upstreamLimits,
} from "./upstream-request.ts";

export {
  DEFAULT_MAX_IN_FLIGHT,
  DEFAULT_TIMEOUT_MS,
  describeNetworkCause,
  type QueryValue,
  UpstreamError,
  type UpstreamFailureLog,
  type UpstreamName,
} from "./upstream-request.ts";

export interface UpstreamReaderConfig {
  baseUrl: string;
  token: string;
  /** Injected fetch (defaults to the global). */
  fetchImpl?: typeof fetch;
  /** Injected failure logger (defaults to one JSON line on stderr). */
  logFailure?: (entry: UpstreamFailureLog) => void;
  /** Per-request timeout in ms (default env SHIPWRIGHT_MCP_SERVER_UPSTREAM_TIMEOUT_MS, else 20000). */
  timeoutMs?: number;
  /** Max in-flight requests per upstream (default env SHIPWRIGHT_MCP_SERVER_UPSTREAM_MAX_IN_FLIGHT, else 3). */
  maxInFlight?: number;
}

type ReaderUpstream = "task-store" | "metrics";

class UpstreamReader {
  readonly #upstream: ReaderUpstream;
  readonly #config: UpstreamReaderConfig;
  readonly #timeoutMs: number;
  readonly #slots: Slots;

  constructor(upstream: ReaderUpstream, config: UpstreamReaderConfig) {
    this.#upstream = upstream;
    this.#config = config;
    const limits = upstreamLimits(config);
    this.#timeoutMs = limits.timeoutMs;
    this.#slots = createSlots(limits.maxInFlight);
  }

  /** The only request a reader can make: method is always GET. */
  async get(
    path: string,
    query: Record<string, QueryValue> = {},
  ): Promise<unknown> {
    return this.#slots.run(() =>
      sendUpstreamRequest({
        upstream: this.#upstream,
        url: buildUpstreamUrl(this.#config.baseUrl, path, query),
        init: {
          method: "GET",
          headers: {
            authorization: `Bearer ${this.#config.token}`,
            accept: "application/json",
          },
        },
        timeoutMs: this.#timeoutMs,
        fetchImpl: this.#config.fetchImpl,
        logFailure: this.#config.logFailure,
      }),
    );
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
