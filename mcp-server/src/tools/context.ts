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

// One reader per upstream URL + credential for the whole process, so state
// keyed on a reader (e.g. the account-list cache) survives across tool calls.
const readers = new Map<string, TaskStoreReader | MetricsReader>();

function shared<R extends TaskStoreReader | MetricsReader>(
  kind: string,
  urlVar: string,
  tokenVar: string,
  build: (config: { baseUrl: string; token: string }) => R,
): R {
  const baseUrl = required(urlVar);
  const token = required(tokenVar);
  const key = `${kind}\0${baseUrl}\0${token}`;
  let reader = readers.get(key) as R | undefined;
  if (!reader) {
    reader = build({ baseUrl, token });
    readers.set(key, reader);
  }
  return reader;
}

/**
 * Each reader is built the first time a handler touches it, so the server
 * starts and lists tools without upstream credentials, and a tool that reads
 * only the task store does not need the metrics variables set. Readers are
 * shared across contexts built from the same environment.
 */
export function contextFromEnv(): ToolContext {
  let taskStore: TaskStoreReader | undefined;
  let metrics: MetricsReader | undefined;
  return {
    get taskStore() {
      taskStore ??= shared(
        "task-store",
        "SHIPWRIGHT_TASK_STORE_URL",
        "SHIPWRIGHT_TASK_STORE_TOKEN",
        (c) => new TaskStoreReader(c),
      );
      return taskStore;
    },
    get metrics() {
      metrics ??= shared(
        "metrics",
        "SHIPWRIGHT_METRICS_URL",
        "SHIPWRIGHT_METRICS_API_KEY",
        (c) => new MetricsReader(c),
      );
      return metrics;
    },
    now: () => new Date(),
  };
}
