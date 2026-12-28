/**
 * catalog/exclusions.ts
 * Upstream GET routes that are on purpose not exposed as metrics, each with
 * the reason. The coverage test accepts a route that is in the catalog or here.
 */

import type { ExcludedRoute } from "./types.ts";

export const excludedRoutes: readonly ExcludedRoute[] = [
  {
    upstream: "metrics",
    route: "/metrics/accounts",
    because:
      "it lists the accounts a caller may read, which is picker context and not a measurement",
  },
  {
    upstream: "metrics",
    route: "/metrics/me",
    because: "it describes the caller's identity and scope, not a measurement",
  },
  {
    upstream: "metrics",
    route: "/metrics/readiness/catalogue",
    because:
      "it is the static list of readiness checks, reference text rather than a metric",
  },
];
