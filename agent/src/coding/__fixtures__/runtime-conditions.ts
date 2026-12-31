/**
 * The runtime's real condition list and scheduled-run gate, for tests.
 * agent-runtime does not export agent-conditions.ts, so it is loaded from
 * beside a module it does export. The types below are the slice the tests use.
 */

import { dirname, join } from "node:path";
import type {
  AgentCondition,
  AgentConditions,
} from "@app-vitals/agent-runtime/agent-extension";

export interface ConditionList extends AgentConditions {
  admit(run: { dispatch: "loop" | "generic"; runtime: "claude" }): {
    admitted: boolean;
  };
}

interface RuntimeConditions {
  createConditionList(opts: { clock: { now(): Date } }): ConditionList;
  createScheduledRunGate(opts: {
    conditions: ConditionList;
    resolveRuntime: () => "claude";
    modelRunsStarted: () => number;
    cronRunReporter?: {
      createRun(cronId: string, startedAt: Date): Promise<string | null>;
      skipRun(
        cronId: string,
        runId: string | null,
        completedAt: Date,
        skipReason: string,
      ): Promise<void>;
    };
    metrics?: {
      count(
        name: string,
        value: number,
        options?: { attributes?: Record<string, string> },
      ): void;
    };
    clock: { now(): Date };
  }): (
    scheduled: { jobId: string; dispatch: "loop" | "generic" },
    run: () => Promise<void>,
  ) => Promise<void>;
}

const runtimeDir = dirname(
  Bun.resolveSync("@app-vitals/agent-runtime/agent-extension", import.meta.dir),
);
export const {
  createConditionList,
  createScheduledRunGate,
}: RuntimeConditions = await import(join(runtimeDir, "agent-conditions.ts"));

/** A real condition list over a millisecond clock, noting each new start. */
export function createTestConditions(now: () => number) {
  const list = createConditionList({ clock: { now: () => new Date(now()) } });
  const started: string[] = [];
  let current: readonly AgentCondition[] = [];
  list.onChange((next) => {
    for (const { type } of next) {
      if (!current.some((c) => c.type === type)) started.push(type);
    }
    current = next;
  });
  return Object.assign(list, { started: started as readonly string[] });
}
