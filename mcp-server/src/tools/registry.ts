/**
 * tools/registry.ts
 * The hand-written list of read-only MCP tools.
 *
 * Every tool module declares a name, a model-facing description, a Zod input
 * schema, a handler and `readOnlyHint: true`. Handlers receive upstream readers
 * whose only method is `get`, so a tool cannot issue a write.
 */

import { z } from "zod";
import {
  adherenceExplainTool,
  adherenceRunTool,
  adherenceSkippedTool,
  adherenceTrendTool,
} from "./adherence-tools.ts";
import { blockedOverview } from "./blocked-overview.ts";
import { accountsListTool, whoamiTool } from "./identity-tools.ts";
import { metricGetTool } from "./metric-get.ts";
import { metricsCatalogTool } from "./metrics-catalog.ts";
import { perfectPrTool } from "./perfect-pr.ts";
import { prGetTool } from "./pr-get.ts";
import { prsListTool } from "./prs-list.ts";
import { reviewFindingsTool } from "./review-findings-tool.ts";
import { sessionGet, sessionsList } from "./sessions.ts";
import { taskGet, tasksList } from "./tasks.ts";
import type { ToolModule } from "./tool-module.ts";

export {
  defineTool,
  type Identity,
  type ToolContext,
  type ToolModule,
} from "./tool-module.ts";

/** Registered tools. Tool modules are added here by later tasks. */
export const registry: readonly ToolModule[] = [
  whoamiTool,
  accountsListTool,
  prsListTool,
  prGetTool,
  reviewFindingsTool,
  sessionsList as ToolModule,
  sessionGet as ToolModule,
  tasksList as ToolModule,
  taskGet as ToolModule,
  blockedOverview as ToolModule,
  metricsCatalogTool,
  metricGetTool,
  adherenceTrendTool,
  adherenceExplainTool,
  adherenceSkippedTool,
  adherenceRunTool,
  perfectPrTool,
];

/** JSON Schema for a tool's input, as the client sees it. */
export function inputJsonSchema(tool: {
  inputSchema: z.ZodObject;
}): Record<string, unknown> {
  return z.toJSONSchema(tool.inputSchema, { io: "input" }) as Record<
    string,
    unknown
  >;
}
