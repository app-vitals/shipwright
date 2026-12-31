/**
 * plugins/shipwright/scripts/reliability/google-cloud.ts
 *
 * Google Cloud implementations of MetricProvider and EventProvider for GKE
 * workloads: Cloud Monitoring `timeSeries.list` and Cloud Logging
 * `entries.list`. Neither sends a credential: the base URL is expected to be a
 * credential broker route, which adds `Authorization`. Only the cluster events
 * log is queried, never container logs. The request paths, methods and access
 * these need are listed in references/reliability-config-schema.md.
 */
import type { Clock } from "../clock.ts";
import {
  type ClusterEvent,
  type EventProvider,
  type MetricProvider,
  type MetricSample,
  ProviderError,
  watches,
} from "./provider.ts";

const NAME = "google-cloud";
const WINDOW_SECONDS = 24 * 60 * 60;
const MAX_PAGES = 10;
const EVENT_PAGE_SIZE = 1000;
const KILL_REASONS = ["Evicted", "OOMKilling", "OOMKilled"];
/**
 * Of the `Unhealthy` events only liveness failures are counted, so the others
 * are left out here and do not use up the page limit. `:` is a substring match.
 */
const EVENT_FILTER = `(jsonPayload.reason=(${KILL_REASONS.map((r) => `"${r}"`).join(" OR ")}) OR (jsonPayload.reason="Unhealthy" AND jsonPayload.message:"Liveness probe failed"))`;
const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const LOG_VIEW =
  /^projects\/[a-z0-9-]+\/locations\/[a-z0-9-]+\/buckets\/[A-Za-z0-9_-]+\/views\/[A-Za-z0-9_-]+$/;

export interface GoogleCloudDeps {
  fetchFn: typeof fetch;
  clock: Clock;
  project: string;
  /** May carry a path prefix, which is kept. */
  baseUrl: string;
}

export interface GoogleCloudEventDeps extends GoogleCloudDeps {
  /** Full log view resource name to read through, in place of the project. */
  logView?: string;
}

interface Page {
  nextPageToken?: string;
}

/**
 * Follows `nextPageToken`; true when `maxPages` cut the read short. A failure
 * reports the operation and the status or error type, never a URL or a body.
 */
async function eachPage<T extends Page>(
  what: string,
  request: (pageToken: string | undefined) => Promise<Response>,
  onPage: (body: T) => void,
  maxPages = MAX_PAGES,
): Promise<boolean> {
  let pageToken: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    try {
      const res = await request(pageToken);
      if (!res.ok)
        throw new ProviderError(
          `Google Cloud ${what} read failed: HTTP ${res.status}`,
        );
      const body = (await res.json()) as T;
      onPage(body);
      pageToken = body.nextPageToken;
    } catch (e) {
      if (e instanceof ProviderError) throw e;
      throw new ProviderError(
        `Google Cloud ${what} read failed (${e instanceof Error ? e.name : "unknown"})`,
      );
    }
    if (!pageToken) return false;
  }
  return true;
}

/** The URL prefix and time window of one read. Rejects a malformed project id. */
function prepare({ project, baseUrl, clock }: GoogleCloudDeps) {
  if (!PROJECT_ID.test(project))
    throw new ProviderError("GOOGLE_CLOUD_PROJECT is not a project id");
  const end = clock.now();
  return {
    base: baseUrl.replace(/\/+$/, ""),
    start: new Date(end.getTime() - WINDOW_SECONDS * 1000).toISOString(),
    end: end.toISOString(),
  };
}

// Kubernetes builds generated suffixes from this alphabet, which has no vowels.
const SAFE = "[bcdfghjklmnpqrstvwxz2456789]";
const POD_SUFFIXES = [
  new RegExp(`-${SAFE}{6,10}-${SAFE}{5}$`), // Deployment
  new RegExp(`-\\d{8,10}-${SAFE}{5}$`), // CronJob
  new RegExp(`-${SAFE}{5}$`), // DaemonSet, Job
  /-\d+$/, // StatefulSet
];

/** The workload that owns a pod, going by the pod's generated name suffix. */
export function workloadName(pod: string): string {
  const suffix = POD_SUFFIXES.find((pattern) => pattern.test(pod));
  return suffix ? pod.replace(suffix, "") : pod;
}

/**
 * The watched name a pod or container belongs to: its workload, then its
 * container. A wildcard never matches a generated pod name, or `api-*` would
 * take in the pods of `api`; a pod name counts only when listed exactly.
 */
function watchedService(
  services: string[],
  pod: string | undefined,
  container: string | undefined,
): string | undefined {
  const workload = pod ? workloadName(pod) : undefined;
  const watched = [workload, container].find(
    (name) => name !== undefined && watches(services, name),
  );
  return watched ?? (pod && services.includes(pod) ? pod : undefined);
}

const METRICS = [
  {
    metric: "restart_count",
    type: "kubernetes.io/container/restart_count",
    aligner: "ALIGN_DELTA",
    combine: (a: number, b: number) => a + b,
  },
  {
    metric: "memory_limit_utilization",
    type: "kubernetes.io/container/memory/limit_utilization",
    // Evictable memory is reclaimed before the limit kills anything.
    labels: ' AND metric.labels.memory_type="non-evictable"',
    aligner: "ALIGN_MAX",
    combine: Math.max,
  },
  {
    metric: "volume_utilization",
    type: "kubernetes.io/pod/volume/utilization",
    aligner: "ALIGN_MAX",
    combine: Math.max,
  },
];

interface TimeSeriesPage extends Page {
  timeSeries?: {
    resource?: { labels?: { pod_name?: string; container_name?: string } };
    points?: {
      interval: { endTime: string };
      value: { int64Value?: string; doubleValue?: number };
    }[];
  }[];
  executionErrors?: unknown[];
}

export function createGoogleCloudMetricProvider(
  deps: GoogleCloudDeps,
): MetricProvider {
  return {
    name: NAME,
    async read({ services }) {
      if (services.length === 0) return { items: [], truncated: false };
      const { base, start, end } = prepare(deps);
      const url = `${base}/v3/projects/${deps.project}/timeSeries`;
      let truncated = false;

      const reads = METRICS.map(async (spec) => {
        const samples = new Map<string, MetricSample>();
        const params = new URLSearchParams({
          filter: `metric.type="${spec.type}"${spec.labels ?? ""}`,
          "interval.startTime": start,
          "interval.endTime": end,
          "aggregation.alignmentPeriod": `${WINDOW_SECONDS}s`,
          "aggregation.perSeriesAligner": spec.aligner,
          view: "FULL",
        });
        const cut = await eachPage<TimeSeriesPage>(
          spec.metric,
          (pageToken) => {
            if (pageToken) params.set("pageToken", pageToken);
            return deps.fetchFn(`${url}?${params}`);
          },
          (body) => {
            // The API answered with only part of the data.
            if (body.executionErrors?.length) truncated = true;
            for (const series of body.timeSeries ?? []) {
              const labels = series.resource?.labels;
              const service = watchedService(
                services,
                labels?.pod_name,
                labels?.container_name,
              );
              if (!service) continue;
              for (const { interval, value } of series.points ?? []) {
                // INT64 values arrive as JSON strings.
                const n = Number(value.int64Value ?? value.doubleValue);
                if (!Number.isFinite(n)) continue;
                const seen = samples.get(service);
                samples.set(service, {
                  service,
                  metric: spec.metric,
                  value: seen ? spec.combine(seen.value, n) : n,
                  timestamp:
                    seen && seen.timestamp > interval.endTime
                      ? seen.timestamp
                      : interval.endTime,
                });
              }
            }
          },
        );
        if (cut) truncated = true;
        return [...samples.values()];
      });

      const items = (await Promise.all(reads)).flat();
      return { items, truncated };
    },
  };
}

interface EntriesPage extends Page {
  entries?: {
    timestamp?: string;
    resource?: { type?: string; labels?: { pod_name?: string } };
    jsonPayload?: {
      reason?: string;
      message?: string;
      involvedObject?: { kind?: string; name?: string; fieldPath?: string };
    };
  }[];
}

export function createGoogleCloudEventProvider(
  deps: GoogleCloudEventDeps,
): EventProvider {
  return {
    name: NAME,
    async read({ services }) {
      if (services.length === 0) return { items: [], truncated: false };
      const { base, start } = prepare(deps);
      const { logView } = deps;
      if (logView && !LOG_VIEW.test(logView))
        throw new ProviderError(
          "GOOGLE_LOG_VIEW is not a log view resource name",
        );

      // The logName clause is what keeps container logs out of every read.
      const anyEvent = `logName="projects/${deps.project}/logs/events" AND timestamp>="${start}"`;
      const list =
        (filter: string, pageSize: number) => (pageToken: string | undefined) =>
          deps.fetchFn(`${base}/v2/entries:list`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              resourceNames: [logView || `projects/${deps.project}`],
              filter,
              orderBy: "timestamp desc",
              pageSize,
              pageToken,
            }),
          });

      const items: ClusterEvent[] = [];
      let reachable = false;
      const noteEntries = (body: EntriesPage) => {
        if (body.entries?.length) reachable = true;
      };
      const truncated = await eachPage<EntriesPage>(
        "events",
        list(`${anyEvent} AND ${EVENT_FILTER}`, EVENT_PAGE_SIZE),
        (body) => {
          noteEntries(body);
          for (const entry of body.entries ?? []) {
            const payload = entry.jsonPayload;
            const object = payload?.involvedObject;
            // A Node event names no pod, so it belongs to no service.
            const pod =
              object?.kind === "Pod"
                ? object.name
                : entry.resource?.type === "k8s_pod"
                  ? entry.resource.labels?.pod_name
                  : undefined;
            if (!pod) continue;
            const container = /\{(.+)\}$/.exec(object?.fieldPath ?? "")?.[1];
            const service = watchedService(services, pod, container);
            if (!service) continue;
            items.push({
              service,
              reason: String(payload?.reason ?? ""),
              message: String(payload?.message ?? ""),
              timestamp: String(entry.timestamp ?? ""),
            });
          }
        },
      );
      if (items.length > 0 || truncated) return { items, truncated };
      // Healthy services have none of these events. One event of any kind tells
      // that from an events log, or log view, that is empty.
      if (!reachable)
        await eachPage<EntriesPage>(
          "events",
          list(anyEvent, 1),
          noteEntries,
          1,
        );
      return { items, truncated, reachable };
    },
  };
}
