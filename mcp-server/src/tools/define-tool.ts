/**
 * tools/define-tool.ts
 * Identity helper for tool modules. Lives apart from registry.ts so tool
 * modules can import it without a cycle through the registry that lists them.
 */

import type { z } from "zod";
import type { ToolModule } from "./registry.ts";

/** Identity helper that keeps the schema type inferred for the handler. */
export function defineTool<S extends z.ZodObject>(
  tool: ToolModule<S>,
): ToolModule<S> {
  return tool;
}
