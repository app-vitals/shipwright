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
