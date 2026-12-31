/**
 * plugins/shipwright/scripts/reliability/sentry-logs.ts
 *
 * Sentry implementation of LogProvider, over the organization events endpoint
 * (`dataset=logs`). A watched service is matched against a log's `service`
 * attribute, then its project slug. Never logs or returns the auth token.
 */
import {
  DEFAULT_SENTRY_BASE_URL,
  type SentryDeps,
} from "../error-patrol/sentry.ts";
import {
  type LogEntry,
  type LogProvider,
  ProviderError,
  watches,
} from "./provider.ts";

const NEXT_RE = /<[^>]*>;\s*rel="next";\s*results="true";\s*cursor="([^"]+)"/;
const MAX_PAGES = 10;
const FIELDS = [
  "timestamp",
  "severity",
  "message",
  "trace",
  "project",
  "service",
];

export function createSentryLogProvider(deps: SentryDeps): LogProvider {
  const base = deps.baseUrl ?? DEFAULT_SENTRY_BASE_URL;
  const org = `${base}/api/0/organizations/${encodeURIComponent(deps.org)}`;

  /** Follows the `Link` cursor for at most MAX_PAGES pages. */
  async function pages(
    path: string,
    params: URLSearchParams,
    what: string,
    onPage: (body: unknown) => void,
  ): Promise<boolean> {
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      if (cursor) params.set("cursor", cursor);
      const res = await deps.fetchFn(`${org}${path}?${params}`, {
        headers: { Authorization: `Bearer ${deps.token}` },
      });
      if (!res.ok)
        throw new ProviderError(
          `Sentry ${what} fetch failed: HTTP ${res.status}`,
        );
      onPage(await res.json());
      cursor = NEXT_RE.exec(res.headers.get("Link") ?? "")?.[1];
      if (!cursor) return false;
    }
    return true;
  }

  return {
    name: "sentry",
    async read({ services }) {
      if (services.length === 0) return { items: [], truncated: false };

      // Project filters take exact slugs, so resolve the patterns first.
      const slugs: string[] = [];
      const projectsTruncated = await pages(
        "/projects/",
        new URLSearchParams(),
        "projects",
        (body) => {
          for (const p of body as Array<{ slug?: string }>)
            if (p.slug && watches(services, p.slug)) slugs.push(p.slug);
        },
      );

      const params = new URLSearchParams({
        dataset: "logs",
        statsPeriod: "24h",
        project: "-1",
        sort: "-timestamp",
        per_page: "100",
        query: [
          ...services.map((s) => `service:${s}`),
          ...slugs.map((s) => `project:${s}`),
        ].join(" OR "),
      });
      for (const field of FIELDS) params.append("field", field);

      const items: LogEntry[] = [];
      const logsTruncated = await pages("/events/", params, "logs", (body) => {
        const rows = (body as { data?: Array<Record<string, unknown>> }).data;
        for (const row of rows ?? []) {
          const service = [row.service, row.project].find(
            (n): n is string => typeof n === "string" && watches(services, n),
          );
          if (!service) continue;
          items.push({
            service,
            timestamp: String(row.timestamp ?? ""),
            severity: String(row.severity ?? ""),
            message: String(row.message ?? ""),
            ...(row.trace ? { traceId: String(row.trace) } : {}),
          });
        }
      });
      return { items, truncated: projectsTruncated || logsTruncated };
    },
  };
}
