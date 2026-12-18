/**
 * tools/context.ts
 * Build the ToolContext handlers run with, from the environment.
 */

import { MetricsReader, TaskStoreReader } from "../upstream/upstream-reader.ts";
import type { ToolContext } from "./registry.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must be set`);
  return value;
}

/**
 * Resolved lazily (per tool call) so the server starts and lists tools
 * without upstream credentials.
 */
export function contextFromEnv(): ToolContext {
  return {
    taskStore: new TaskStoreReader({
      baseUrl: required("SHIPWRIGHT_TASK_STORE_URL"),
      token: required("SHIPWRIGHT_TASK_STORE_TOKEN"),
    }),
    metrics: new MetricsReader({
      baseUrl: required("SHIPWRIGHT_METRICS_URL"),
      token: required("SHIPWRIGHT_METRICS_TOKEN"),
    }),
    now: () => new Date(),
  };
}
