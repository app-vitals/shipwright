/**
 * tools/registry.ts
 * The hand-written list of read-only MCP tools.
 *
 * Every tool module declares a name, a model-facing description, a Zod input
 * schema, a handler and `readOnlyHint: true`. Handlers receive upstream readers
 * whose only method is `get`, so a tool cannot issue a write.
 */

import type { z } from "zod";
import type {
  MetricsReader,
  TaskStoreReader,
} from "../upstream/upstream-reader.ts";

/** What a handler may touch: GET-only readers and a clock. */
export interface ToolContext {
  taskStore: TaskStoreReader;
  metrics: MetricsReader;
  now: () => Date;
}

export interface ToolModule<S extends z.ZodObject = z.ZodObject> {
  name: string;
  /** Model-facing: say what the tool answers and when to use it. */
  description: string;
  inputSchema: S;
  readOnlyHint: true;
  /** Valid sample input, used by the read-only walk test. Defaults to `{}`. */
  exampleInput?: z.input<S>;
  handler: (args: z.output<S>, ctx: ToolContext) => Promise<unknown>;
}

/** Identity helper that keeps the schema type inferred for the handler. */
export function defineTool<S extends z.ZodObject>(
  tool: ToolModule<S>,
): ToolModule<S> {
  return tool;
}

/** Registered tools. Tool modules are added here by later tasks. */
export const registry: readonly ToolModule[] = [];
