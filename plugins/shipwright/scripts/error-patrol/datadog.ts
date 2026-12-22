/**
 * plugins/shipwright/scripts/error-patrol/datadog.ts
 *
 * Datadog Error Tracking implementation of ErrorProvider.
 *
 * Endpoints (Datadog API v2, scopes error_tracking_read / error_tracking_write):
 *   POST /api/v2/error-tracking/issues/search        list (track or persona required)
 *   GET  /api/v2/error-tracking/issues/{id}          detail
 *   PUT  /api/v2/error-tracking/issues/{id}/state    resolve
 *
 * Search returns at most 100 issues per issue state per request. When a query
 * hits that cap, results are partitioned by `service` (each service searched
 * on its own, then excluded from the next catch-all query). A single service
 * that still hits the cap has its time window halved; when halving stops
 * finding new issues (long-lived issues match every sub-window) or reaches
 * the 1h floor, the search throws rather than reporting a partial list.
 *
 * The Datadog `service` tag is the provider "project": it is what the caller
 * maps to a repo, and unmapped services are flagged by repo-filter.ts.
 * API/APP keys are only ever sent as request headers; never logged, put in
 * error messages, or returned.
 */
import type {
  ErrorIssue,
  ErrorIssueDetail,
  ErrorProvider,
  ServiceMappingInput,
} from "./provider.ts";

export const DEFAULT_DATADOG_SITE = "datadoghq.com";
/** Documented per-state cap on a single search response. */
export const DATADOG_SEARCH_CAP = 100;
export const DEFAULT_LOOKBACK_DAYS = 30;
/** Windows at or below this size are not split further. */
const MIN_WINDOW_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** "Unresolved" in Datadog terms. */
const UNRESOLVED_STATES = ["OPEN", "ACKNOWLEDGED"] as const;

export interface DatadogDeps {
  fetchFn: typeof fetch;
  apiKey: string;
  appKey: string;
  /** Datadog site, e.g. datadoghq.com or datadoghq.eu. */
  site?: string;
  lookbackDays?: number;
  now?: () => number;
}

const SITE_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;

/** Rejects anything that is not a bare hostname so keys cannot be sent to an odd URL. */
export function normalizeSite(site: string | undefined): string {
  const s = (site || DEFAULT_DATADOG_SITE).trim().replace(/^(api|app)\./i, "");
  if (!SITE_RE.test(s)) throw new Error("Invalid DD_SITE");
  return s;
}

interface RawIssue {
  id?: string;
  attributes?: Record<string, unknown>;
}

const str = (v: unknown): string => (v == null ? "" : String(v));
/** Quotes a tag value for the event search syntax. */
const quote = (v: string): string => `"${v.replace(/["\\]/g, "\\$&")}"`;
const iso = (ms: unknown): string =>
  typeof ms === "number" ? new Date(ms).toISOString() : "";

export function normalizeIssue(
  raw: RawIssue,
  appBase: string,
  stats: { count?: number; users?: number } = {},
): ErrorIssue {
  const a = raw.attributes ?? {};
  const id = str(raw.id);
  const type = str(a.error_type);
  const message = str(a.error_message);
  const fn = str(a.function_name);
  const file = str(a.file_path);
  return {
    id,
    shortId: id,
    title: type && message ? `${type}: ${message}` : type || message,
    culprit: fn && file ? `${file} in ${fn}` : fn || file,
    permalink: `${appBase}/error-tracking/issue/${encodeURIComponent(id)}`,
    count: stats.count ?? 0,
    userCount: stats.users ?? 0,
    firstSeen: iso(a.first_seen),
    lastSeen: iso(a.last_seen),
    project: str(a.service),
  };
}

export function createDatadogProvider(deps: DatadogDeps): ErrorProvider {
  const site = normalizeSite(deps.site);
  const apiBase = `https://api.${site}`;
  const appBase = `https://app.${site}`;
  const now = deps.now ?? Date.now;
  const lookbackMs = (deps.lookbackDays ?? DEFAULT_LOOKBACK_DAYS) * DAY_MS;
  const headers = {
    "DD-API-KEY": deps.apiKey,
    "DD-APPLICATION-KEY": deps.appKey,
  };

  async function call(
    path: string,
    what: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const res = await deps.fetchFn(`${apiBase}${path}`, {
      ...init,
      headers: { ...headers, ...(init.headers ?? {}) },
    });
    if (!res.ok) throw new Error(`Datadog ${what} failed: HTTP ${res.status}`);
    return res;
  }

  /** One search request; returns the result count and the newly added ids. */
  async function search(
    state: string,
    query: string,
    from: number,
    to: number,
    out: Map<string, ErrorIssue>,
  ): Promise<{ capped: boolean; ids: Set<string> }> {
    const res = await call(
      "/api/v2/error-tracking/issues/search?include=issue",
      "issue search",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          data: {
            type: "search_request",
            attributes: { query, from, to, persona: "ALL", states: [state] },
          },
        }),
      },
    );
    const body = (await res.json()) as {
      data?: Array<{
        id?: string;
        attributes?: { total_count?: number; impacted_users?: number };
      }>;
      included?: Array<RawIssue & { type?: string }>;
    };
    const results = body.data ?? [];
    const included = new Map(
      (body.included ?? [])
        .filter((i) => i.type === "issue")
        .map((i) => [str(i.id), i]),
    );
    const ids = new Set<string>();
    for (const r of results) {
      const id = str(r.id);
      const issue = included.get(id);
      if (!issue) continue;
      ids.add(id);
      if (out.has(id)) continue;
      out.set(
        id,
        normalizeIssue(issue, appBase, {
          count: r.attributes?.total_count,
          users: r.attributes?.impacted_users,
        }),
      );
    }
    return { capped: results.length >= DATADOG_SEARCH_CAP, ids };
  }

  const truncated = (state: string, scope: string): Error =>
    new Error(
      `Datadog issue search truncated: ${state} issues for ${scope} exceed the ${DATADOG_SEARCH_CAP}-issue cap and cannot be split further`,
    );

  /**
   * Searches one service, halving the time window while a request hits the
   * cap. Long-lived issues match every sub-window, so a split that finds no
   * issue the parent did not already return, or a capped window at the
   * MIN_WINDOW_MS floor, throws instead of returning a partial list.
   */
  async function searchService(
    state: string,
    service: string,
    from: number,
    to: number,
    out: Map<string, ErrorIssue>,
    parentIds?: Set<string>,
  ): Promise<void> {
    const query = `service:${quote(service)}`;
    const { capped, ids } = await search(state, query, from, to, out);
    if (!capped) return;
    const scope = `service ${service}`;
    if (parentIds && [...ids].every((id) => parentIds.has(id)))
      throw truncated(state, scope);
    if (to - from <= MIN_WINDOW_MS) throw truncated(state, scope);
    const mid = Math.floor((from + to) / 2);
    await searchService(state, service, from, mid, out, ids);
    await searchService(state, service, mid, to, out, ids);
  }

  /**
   * Searches all services. When a request hits the cap, each service seen in
   * it is searched on its own, then excluded from the next catch-all query,
   * until a catch-all query comes back under the cap.
   */
  async function searchState(
    state: string,
    from: number,
    to: number,
    out: Map<string, ErrorIssue>,
  ): Promise<void> {
    const done = new Set<string>();
    for (;;) {
      const query = done.size
        ? [...done].map((s) => `-service:${quote(s)}`).join(" ")
        : "*";
      const { capped, ids } = await search(state, query, from, to, out);
      if (!capped) return;
      const fresh = new Set<string>();
      for (const id of ids) {
        const svc = out.get(id)?.project ?? "";
        if (svc && !done.has(svc)) fresh.add(svc);
      }
      if (!fresh.size) throw truncated(state, "issues with no new service tag");
      for (const svc of [...fresh].sort()) {
        await searchService(state, svc, from, to, out);
        done.add(svc);
      }
    }
  }

  async function listUnresolvedIssues(): Promise<ErrorIssue[]> {
    const to = now();
    const from = to - lookbackMs;
    const out = new Map<string, ErrorIssue>();
    for (const state of UNRESOLVED_STATES)
      await searchState(state, from, to, out);
    return [...out.values()];
  }

  return {
    name: "datadog",
    listUnresolvedIssues,
    async getIssueDetail(issueId): Promise<ErrorIssueDetail> {
      const res = await call(
        `/api/v2/error-tracking/issues/${encodeURIComponent(issueId)}?include=samples`,
        "issue fetch",
      );
      const body = (await res.json()) as { data?: RawIssue };
      return {
        issue: normalizeIssue(body.data ?? { id: issueId }, appBase),
        stackTrace: body,
      };
    },
    async listServiceMappingInput(): Promise<ServiceMappingInput[]> {
      const services = new Set<string>();
      for (const i of await listUnresolvedIssues())
        if (i.project) services.add(i.project);
      return [...services].sort().map((s) => ({ project: s, services: [s] }));
    },
    async resolveIssue(issueId): Promise<void> {
      await call(
        `/api/v2/error-tracking/issues/${encodeURIComponent(issueId)}/state`,
        "issue resolve",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            data: {
              id: issueId,
              type: "error_tracking_issue",
              attributes: { state: "RESOLVED" },
            },
          }),
        },
      );
    },
  };
}
