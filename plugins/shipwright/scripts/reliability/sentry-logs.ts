/**
 * plugins/shipwright/scripts/reliability/sentry-logs.ts
 *
 * Sentry implementation of LogProvider, over the organization events endpoint
 * (`dataset=logs`). A watched service is matched against a log's `service`
 * attribute, then its project slug. A `service` tag does not count: the SDKs do
 * not copy scope tags onto logs. Never logs or returns the auth token.
 */
import { createSentryClient, type SentryDeps } from "../error-patrol/sentry.ts";
import {
  type LogEntry,
  type LogProvider,
  ProviderError,
  watches,
} from "./provider.ts";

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
  const { orgPath, eachPage, listProjectSlugs } = createSentryClient(
    deps,
    (message) => new ProviderError(message),
  );

  return {
    name: "sentry",
    async read({ services }) {
      if (services.length === 0) return { items: [], truncated: false };

      // Project filters take exact slugs, so resolve the patterns first.
      const projects = await listProjectSlugs(MAX_PAGES);
      const slugs = projects.slugs.filter((slug) => watches(services, slug));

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
      const logsTruncated = await eachPage(
        `${orgPath}/events/`,
        "logs fetch",
        (body) => {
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
        },
        params,
        MAX_PAGES,
      );
      return { items, truncated: projects.truncated || logsTruncated };
    },
  };
}
