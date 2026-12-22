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
 * Search returns at most 100 issues per issue state per request. When a
 * (state, time window) query hits that cap, the window is split in half and
 * both halves are searched again, so issues beyond the cap are still reached.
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

  async function searchWindow(
    state: string,
    from: number,
    to: number,
    out: Map<string, ErrorIssue>,
  ): Promise<void> {
    const res = await call(
      "/api/v2/error-tracking/issues/search?include=issue",
      "issue search",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          data: {
            type: "search_request",
            attributes: {
              query: "*",
              from,
              to,
              persona: "ALL",
              states: [state],
            },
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
    if (results.length >= DATADOG_SEARCH_CAP && to - from > MIN_WINDOW_MS) {
      const mid = Math.floor((from + to) / 2);
      await searchWindow(state, from, mid, out);
      await searchWindow(state, mid, to, out);
      return;
    }
    const included = new Map(
      (body.included ?? [])
        .filter((i) => i.type === "issue")
        .map((i) => [str(i.id), i]),
    );
    for (const r of results) {
      const id = str(r.id);
      const issue = included.get(id);
      if (!issue || out.has(id)) continue;
      out.set(
        id,
        normalizeIssue(issue, appBase, {
          count: r.attributes?.total_count,
          users: r.attributes?.impacted_users,
        }),
      );
    }
  }

  async function listUnresolvedIssues(): Promise<ErrorIssue[]> {
    const to = now();
    const from = to - lookbackMs;
    const out = new Map<string, ErrorIssue>();
    for (const state of UNRESOLVED_STATES)
      await searchWindow(state, from, to, out);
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
