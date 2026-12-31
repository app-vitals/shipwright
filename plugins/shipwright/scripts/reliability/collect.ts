/**
 * plugins/shipwright/scripts/reliability/collect.ts
 *
 * Reads each data kind from the first configured provider that returns data for
 * the watched services, or shows it has none, and reports which supplied it and
 * which were skipped.
 * No repo file selects a provider: one is configured when its settings are in
 * the environment, and each list below is in its fixed default order.
 */
import { type Clock, SystemClock } from "../clock.ts";
import { DEFAULT_SENTRY_BASE_URL } from "../error-patrol/sentry.ts";
import { loadReliabilityConfig, type ReliabilityConfig } from "./config.ts";
import {
  createGoogleCloudEventProvider,
  createGoogleCloudMetricProvider,
} from "./google-cloud.ts";
import {
  type ClusterEvent,
  type DataProvider,
  type EventProvider,
  type LogEntry,
  type LogProvider,
  type MetricProvider,
  type MetricSample,
  ProviderError,
  type ProviderRead,
  type ReliabilityQuery,
} from "./provider.ts";
import { createSentryLogProvider } from "./sentry-logs.ts";

export interface ProviderSets {
  metrics: MetricProvider[];
  events: EventProvider[];
  logs: LogProvider[];
}

export interface KindReport<T> extends ProviderRead<T> {
  /** The provider that supplied `items`; null when none had data or showed it has none. */
  provider: string | null;
  skipped: { provider: string; reason: string }[];
}

export interface ReliabilityReport {
  metrics: KindReport<MetricSample>;
  events: KindReport<ClusterEvent>;
  logs: KindReport<LogEntry>;
  /** Kinds no provider supplied. */
  unavailable: (keyof ProviderSets)[];
}

type Env = Record<string, string | undefined>;

export function defaultProviders(
  env: Env,
  fetchFn: typeof fetch = fetch,
  clock: Clock = SystemClock(),
): ProviderSets {
  const logs: LogProvider[] = [];
  const org = env.SENTRY_ORG;
  const token = env.SENTRY_AUTH_TOKEN;
  if (org && token)
    logs.push(
      createSentryLogProvider({
        fetchFn,
        org,
        token,
        baseUrl: env.SENTRY_BASE_URL || DEFAULT_SENTRY_BASE_URL,
      }),
    );

  const metrics: MetricProvider[] = [];
  const events: EventProvider[] = [];
  const project = env.GOOGLE_CLOUD_PROJECT;
  const monitoringUrl = env.GOOGLE_MONITORING_BASE_URL;
  const loggingUrl = env.GOOGLE_LOGGING_BASE_URL;
  if (project && monitoringUrl)
    metrics.push(
      createGoogleCloudMetricProvider({
        fetchFn,
        clock,
        project,
        baseUrl: monitoringUrl,
      }),
    );
  if (project && loggingUrl)
    events.push(
      createGoogleCloudEventProvider({
        fetchFn,
        clock,
        project,
        baseUrl: loggingUrl,
        logView: env.GOOGLE_LOG_VIEW,
      }),
    );
  return { metrics, events, logs };
}

/** The first read that returns data, or shows there is none, is also the test read. */
async function firstWithData<T>(
  providers: DataProvider<T>[],
  query: ReliabilityQuery,
): Promise<KindReport<T>> {
  const skipped: KindReport<T>["skipped"] = [];
  for (const provider of providers) {
    try {
      const { items, truncated, reachable } = await provider.read(query);
      if (items.length > 0 || reachable)
        return { provider: provider.name, items, truncated, skipped };
      skipped.push({ provider: provider.name, reason: "no data" });
    } catch (e) {
      // Any other error may quote a header or payload, so only its type is kept.
      const reason =
        e instanceof ProviderError
          ? e.message
          : `read failed (${e instanceof Error ? e.name : "unknown"})`;
      skipped.push({ provider: provider.name, reason });
    }
  }
  return { provider: null, items: [], truncated: false, skipped };
}

export async function collect(
  config: ReliabilityConfig,
  providers: ProviderSets,
): Promise<ReliabilityReport> {
  const query = { services: config.services };
  const [metrics, events, logs] = await Promise.all([
    firstWithData(providers.metrics, query),
    firstWithData(providers.events, query),
    firstWithData(providers.logs, query),
  ]);
  const report = { metrics, events, logs };
  return {
    ...report,
    unavailable: (["metrics", "events", "logs"] as const).filter(
      (kind) => report[kind].provider === null,
    ),
  };
}

/** Null, with no provider read, for a repo without reliability.yml. */
export async function collectForRepo(
  repo: string,
  env: Env,
  fetchFn: typeof fetch = fetch,
): Promise<ReliabilityReport | null> {
  const config = loadReliabilityConfig(repo);
  return config ? collect(config, defaultProviders(env, fetchFn)) : null;
}
