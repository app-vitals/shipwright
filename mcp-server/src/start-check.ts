/**
 * mcp-server/src/start-check.ts
 *
 * One GET-only read against each configured upstream at start, so a bad URL or credential
 * fails fast with a clear message. It also detects a write-capable task-store
 * token and logs a warning (never a refusal).
 *
 * Scope detection: the task-store has no "who am I" endpoint, so the check
 * reads GET /tokens (admin listing; read-only tokens seeded by
 * TASK_STORE_SEED_READONLY_TOKEN are agentId null and may list) and finds its
 * own row by SHA-256 of the token — the same hash the store persists. No write
 * is ever attempted. A token that is listed as readOnly=false, is not listed,
 * or cannot list (403) cannot be shown to be read-only, so it warns.
 *
 * Nothing here logs or throws a credential: errors carry the upstream name and
 * status only (see UpstreamError).
 */

import { createHash } from "node:crypto";
import type { UpstreamConfig } from "./config.ts";
import {
  MetricsReader,
  TaskStoreReader,
  UpstreamError,
} from "./upstream/upstream-reader.ts";

export interface StartCheckLogger {
  info(message: string): void;
  warn(message: string): void;
}

export class StartCheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StartCheckError";
  }
}

function describeFailure(upstream: string, err: unknown): StartCheckError {
  const detail =
    err instanceof UpstreamError
      ? err.message
      : `${upstream} upstream check failed`;
  return new StartCheckError(
    `Start check failed: ${detail}. Verify the ${upstream} URL and credential variables.`,
  );
}

const WRITE_RISK =
  "SHIPWRIGHT_TASK_STORE_TOKEN is write-capable (or could not be verified as read-only). mcp-server only reads, so a write-capable token needlessly widens the blast radius if this service is compromised; use a read-only token (see TASK_STORE_SEED_READONLY_TOKEN).";

export async function runStartCheck(
  config: UpstreamConfig,
  log: StartCheckLogger,
  fetchImpl?: typeof fetch,
): Promise<void> {
  const taskStore = new TaskStoreReader({ ...config.taskStore, fetchImpl });

  let rows: unknown;
  let introspectable = true;
  try {
    rows = await taskStore.get("/tokens");
  } catch (err) {
    if (err instanceof UpstreamError && err.status === 403) {
      introspectable = false;
    } else {
      throw describeFailure("task-store", err);
    }
  }

  if (introspectable) {
    const hash = createHash("sha256")
      .update(config.taskStore.token)
      .digest("hex");
    const own = Array.isArray(rows)
      ? (rows as { token?: unknown; readOnly?: unknown }[]).find(
          (r) => r?.token === hash,
        )
      : undefined;
    if (own?.readOnly !== true) log.warn(WRITE_RISK);
  } else {
    log.warn(WRITE_RISK);
  }
  log.info("task-store reachable");

  // No chat request is made at start: every chat API call names a person.
  log.info(
    config.chat
      ? "admin chat API configured; chat tools enabled"
      : "SHIPWRIGHT_MCP_SERVER_ADMIN_URL and SHIPWRIGHT_MCP_SERVER_CHAT_KEY are not set; chat tools disabled",
  );

  if (!config.metrics) {
    log.warn(
      "SHIPWRIGHT_METRICS_URL and SHIPWRIGHT_METRICS_API_KEY are not set; metrics upstream not configured, skipping its check.",
    );
    return;
  }
  const metrics = new MetricsReader({ ...config.metrics, fetchImpl });
  try {
    await metrics.get("/metrics/summary");
  } catch (err) {
    throw describeFailure("metrics", err);
  }
  log.info("metrics reachable");
}
