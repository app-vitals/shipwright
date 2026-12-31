/**
 * Attributes added to the `http_request_ms` metric for GET /tasks: who called
 * and what shape of query they sent, to find what fills the pg pool.
 *
 * Cardinality is bounded on purpose: parameter values are never read (except
 * `limit`, clamped), and only names the query schema declares are recorded.
 */

import { TaskListQuerySchema } from "../openapi-schemas.ts";
import { allowedQueryParams } from "./reject-unknown-query.ts";

/** Parameters that page or shape the response rather than filter it. */
const NON_FILTER_PARAMS = new Set(["limit", "cursor", "sort", "fields"]);

const FILTER_PARAMS = allowedQueryParams(TaskListQuerySchema)
  .filter((name) => !NON_FILTER_PARAMS.has(name))
  .sort();

/** Largest `limit` recorded exactly; the route's cap for projected reads. */
const MAX_EXACT_LIMIT = 1000;

function limitLabel(raw: string | undefined): string {
  const n = Number.parseInt(raw ?? "", 10);
  if (!n) return "unset";
  if (n < 0) return "invalid";
  return n > MAX_EXACT_LIMIT ? `>${MAX_EXACT_LIMIT}` : String(n);
}

export function taskListMetricAttributes(
  /** null = admin token, string = agent token, undefined = not authenticated. */
  agentId: string | null | undefined,
  queries: Record<string, string[] | undefined>,
): Record<string, string | boolean> {
  const filters = FILTER_PARAMS.filter((name) => Object.hasOwn(queries, name));
  return {
    caller_type:
      agentId === undefined
        ? "anonymous"
        : agentId === null
          ? "admin"
          : "agent",
    ...(agentId ? { agent_id: agentId } : {}),
    limit: limitLabel(queries.limit?.[0]),
    fields: Boolean(queries.fields?.[0]),
    filters: filters.join(",") || "none",
  };
}
