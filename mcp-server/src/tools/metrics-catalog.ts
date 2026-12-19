/**
 * tools/metrics-catalog.ts
 * `metrics_catalog`: list the metrics Shipwright can measure, optionally
 * narrowed by a search word. Answers from the in-repo catalog; no upstream call.
 */

import { z } from "zod";
import { catalog, type MetricEntry } from "../catalog/index.ts";
import { buildEnvelope } from "../envelope.ts";
import { defineTool } from "./tool-module.ts";

export function matchesSearch(entry: MetricEntry, search: string): boolean {
  const needle = search.trim().toLowerCase();
  if (needle === "") return true;
  return [entry.id, entry.title, entry.meaning].some((s) =>
    s.toLowerCase().includes(needle),
  );
}

export const metricsCatalogTool = defineTool({
  name: "metrics_catalog",
  description:
    "List the metrics Shipwright can report, with what each means, its unit, the filters and groupBy choices it supports, and what it depends on. Use this first to find the right metric id for `metric_get`. Pass `search` to narrow by a word in the id, title or meaning.",
  inputSchema: z.object({
    search: z
      .string()
      .optional()
      .describe(
        "Optional word to match, case-insensitive, against metric id, title and meaning.",
      ),
  }),
  readOnlyHint: true,
  exampleInput: { search: "pr" },
  rowFields: [
    "id",
    "title",
    "meaning",
    "unit",
    "filters",
    "buckets",
    "graphed",
    "dependencies",
  ],
  exampleQuestion: "Which metrics can you tell me about pull requests?",
  handler: async ({ search }, ctx) => {
    const rows = catalog
      .filter((e) => (search === undefined ? true : matchesSearch(e, search)))
      .map((e) => ({
        id: e.id,
        title: e.title,
        meaning: e.meaning,
        unit: e.unit,
        filters: e.filters,
        buckets: e.buckets,
        graphed: e.graphed,
        dependencies: e.dependencies,
      }));
    return buildEnvelope({
      data: rows,
      asOf: ctx.now().toISOString(),
      filters: search === undefined ? {} : { search },
      total: rows.length,
    });
  },
});
