/**
 * Parity: the agent's no-progress skip reason must equal the one the
 * task-store's StaleClaimReaper records, so reaps and no-progress dispatches
 * share one skip streak.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { NO_PROGRESS_SKIP_REASON } from "./loop-orchestrator.ts";

describe("NO_PROGRESS_SKIP_REASON parity", () => {
  it("matches task-store/src/task-service.ts", () => {
    const src = readFileSync(
      resolve(import.meta.dir, "../../../task-store/src/task-service.ts"),
      "utf8",
    );
    const m = /export const NO_PROGRESS_SKIP_REASON = "([^"]+)"/.exec(src);
    expect(m?.[1]).toBe(NO_PROGRESS_SKIP_REASON);
  });
});
