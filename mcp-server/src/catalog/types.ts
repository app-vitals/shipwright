/**
 * catalog/types.ts
 * Shape of one metric catalog entry.
 *
 * The catalog is the model-facing map of what Shipwright can measure: for each
 * metric, what it means, its unit, the one upstream GET route that serves it,
 * and which filters and buckets that route takes.
 */

export type CatalogUpstream = "task-store" | "metrics";

export interface MetricEntry {
  /** Stable kebab-case id, unique across the catalog. */
  id: string;
  title: string;
  /** One paragraph: what the figure is and how to read it. */
  meaning: string;
  /** What a value is counted or measured in. */
  unit: string;
  upstream: CatalogUpstream;
  /** Upstream GET path, exactly as the upstream registers it. */
  route: string;
  /** Query parameters that narrow the figure. */
  filters: readonly string[];
  /** Grouping or bucketing choices the route offers (`groupBy`, `bucket`). */
  buckets: readonly string[];
  /** True when the dashboard draws this figure as a chart. */
  graphed: boolean;
  /** What must be running or enabled upstream for the route to answer. */
  dependencies: readonly string[];
}

/** An upstream GET route deliberately left out of the catalog. */
export interface ExcludedRoute {
  upstream: CatalogUpstream;
  route: string;
  /** Why the route is not exposed as a metric ("not exposed, because ..."). */
  because: string;
}
