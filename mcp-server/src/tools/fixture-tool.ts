/**
 * Registry test fixture: a read-only tool that makes one GET upstream call.
 * Not part of the registry; tests pass it in explicitly.
 */

import { z } from "zod";
import { defineTool } from "./registry.ts";

export const echoTool = defineTool({
  name: "fixture_echo",
  description: "Test fixture: read one task by id and echo it back.",
  inputSchema: z.object({ id: z.string().default("t1") }),
  readOnlyHint: true,
  exampleInput: { id: "t1" },
  handler: async ({ id }, ctx) => ({
    task: await ctx.taskStore.get(`/tasks/${id}`),
    asOf: ctx.now().toISOString(),
  }),
});

/** Fixture with documented inputs and docs metadata, for the docs generator test. */
export const richTool = defineTool({
  name: "tasks_summary",
  description: "Count tasks by status.",
  inputSchema: z.object({
    repo: z.string().describe("org/repo"),
    window: z.enum(["day", "week"]).default("week"),
    limit: z.number().optional(),
  }),
  readOnlyHint: true,
  rowFields: ["status", "count"],
  exampleQuestion: "How many tasks are blocked this week?",
  handler: async () => [],
});

/** Fixture with no inputs and no docs metadata. */
export const noopTool = defineTool({
  name: "noop",
  description: "d",
  inputSchema: z.object({}),
  readOnlyHint: true,
  handler: async () => null,
});
