/**
 * tools/registry.ts
 * The hand-written list of read-only MCP tools.
 *
 * Every tool module declares a name, a model-facing description, a Zod input
 * schema, a handler and `readOnlyHint: true`. Handlers receive upstream readers
 * whose only method is `get`, so a tool cannot issue a write.
 */

import { z } from "zod";
import { sessionGet, sessionsList } from "./sessions.ts";
import type {
  MetricsReader,
  TaskStoreReader,
} from "../upstream/upstream-reader.ts";

/**
 * Who is calling: a signed-in user, or the service token's identity. A context
 * with no identity is treated as the service identity.
 */
export type Identity =
  | { kind: "user"; email: string; admin?: boolean }
  | { kind: "service" };

/** What a handler may touch: GET-only readers, a clock and the caller. */
export interface ToolContext {
  taskStore: TaskStoreReader;
  metrics: MetricsReader;
  now: () => Date;
  identity?: Identity;
}

export interface ToolModule<S extends z.ZodObject = z.ZodObject> {
  name: string;
  /** Model-facing: say what the tool answers and when to use it. */
  description: string;
  inputSchema: S;
  readOnlyHint: true;
  /** Valid sample input, used by the read-only walk test. Defaults to `{}`. */
  exampleInput?: z.input<S>;
  /** Fields on each row the tool returns; listed in docs/mcp-tools.md. */
  rowFields?: readonly string[];
  /** One question a user might ask that this tool answers; used in the docs. */
  exampleQuestion?: string;
  handler: (args: z.output<S>, ctx: ToolContext) => Promise<unknown>;
}

/** Identity helper that keeps the schema type inferred for the handler. */
export function defineTool<S extends z.ZodObject>(
  tool: ToolModule<S>,
): ToolModule<S> {
  return tool;
}

/** Registered tools. Tool modules are added here by later tasks. */
export const registry: readonly ToolModule[] = [
  sessionsList as ToolModule,
  sessionGet as ToolModule,
];

/** JSON Schema for a tool's input, as the client sees it. */
export function inputJsonSchema(tool: ToolModule): Record<string, unknown> {
  return z.toJSONSchema(tool.inputSchema, { io: "input" }) as Record<
    string,
    unknown
  >;
}
