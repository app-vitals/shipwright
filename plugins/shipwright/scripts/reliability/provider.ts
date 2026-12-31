/**
 * plugins/shipwright/scripts/reliability/provider.ts
 *
 * Provider interfaces for the reliability signals of watched services: platform
 * metrics, cluster events and app logs. A backend implements the interface for
 * each kind it can supply; collect.ts decides which one is used.
 */

export interface ReliabilityQuery {
  /** Watched-service name patterns; `*` is the only wildcard. */
  services: string[];
}

export interface MetricSample {
  service: string;
  metric: string;
  value: number;
  timestamp: string;
}

export interface ClusterEvent {
  service: string;
  reason: string;
  message: string;
  timestamp: string;
}

export interface LogEntry {
  service: string;
  timestamp: string;
  severity: string;
  message: string;
  traceId?: string;
}

export interface ProviderRead<T> {
  items: T[];
  /** True when the provider held more than the read was bounded to. */
  truncated: boolean;
  /**
   * Set on a read with no items when the source is known to hold other data, so
   * having none is the answer and not a sign of a source that is not reached.
   */
  reachable?: boolean;
}

export interface DataProvider<T> {
  readonly name: string;
  /** Returns data for watched services only. */
  read(query: ReliabilityQuery): Promise<ProviderRead<T>>;
}

export type MetricProvider = DataProvider<MetricSample>;
export type EventProvider = DataProvider<ClusterEvent>;
export type LogProvider = DataProvider<LogEntry>;

/** A failure whose message is safe to report: it holds no secret or payload. */
export class ProviderError extends Error {
  override name = "ProviderError";
}

/** Whether `name` matches one of the watched-service patterns in full. */
export function watches(patterns: string[], name: string): boolean {
  return patterns.some((pattern) => {
    const source = pattern
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- every metacharacter is escaped above; the pattern comes from the repo's schema-checked reliability.yml
    return new RegExp(`^${source}$`).test(name);
  });
}
