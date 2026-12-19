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
 * Each reader is built the first time a handler touches it, so the server
 * starts and lists tools without upstream credentials, and a tool that reads
 * only the task store does not need the metrics variables set.
 */
export function contextFromEnv(): ToolContext {
  let taskStore: TaskStoreReader | undefined;
  let metrics: MetricsReader | undefined;
  return {
    get taskStore() {
      taskStore ??= new TaskStoreReader({
        baseUrl: required("SHIPWRIGHT_TASK_STORE_URL"),
        token: required("SHIPWRIGHT_TASK_STORE_TOKEN"),
      });
      return taskStore;
    },
    get metrics() {
      metrics ??= new MetricsReader({
        baseUrl: required("SHIPWRIGHT_METRICS_URL"),
        token: required("SHIPWRIGHT_METRICS_API_KEY"),
      });
      return metrics;
    },
    now: () => new Date(),
  };
}
