/**
 * agent/src/coding/dispatch-gate-recorder.ts
 *
 * Records required-dispatch gate outcomes from the loop (review-dispatch-gate-3.4).
 * After a review or dev-task run, evaluates the run with the pure evaluator in
 * dispatch-gate.ts and POSTs the outcome to the task-store gate route
 * (POST /prs/:id/gate for review, POST /tasks/:id/gate for dev-task).
 *
 * Modes (SHIPWRIGHT_LOOP_DISPATCH_GATE): `off` does nothing at all, `report`
 * (default, also the fallback for an unknown value) records the outcome and
 * changes no other state. `enforce` posts mode `enforce` (the task-store route
 * applies the transition) and hands a miss to the phase-owned reaction in
 * dispatch-gate-reaction.ts.
 *
 * Fail-soft end to end: nothing here ever throws into the loop.
 */

import type { RunTelemetry } from "@app-vitals/agent-runtime/run-telemetry";
import devTaskStepsFile from "../../../plugins/shipwright/references/required-steps/dev-task.json" with {
  type: "json",
};
import reviewStepsFile from "../../../plugins/shipwright/references/required-steps/review.json" with {
  type: "json",
};
import {
  DEFAULT_IMPLEMENTATION_TYPE,
  evaluateDispatchGate,
  type GatePhase,
  parseReviewTypes,
  type RequiredStep,
} from "./dispatch-gate.ts";
import type { GatedRecord, GateReaction } from "./dispatch-gate-reaction.ts";
import {
  parseStatedReasons,
  parseStepsRan,
  type StatedReason,
  type StepRan,
} from "./stated-reasons.ts";

export const DISPATCH_GATE_ENV = "SHIPWRIGHT_LOOP_DISPATCH_GATE";

export type LoopGateMode = "off" | "report" | "enforce";

/** Parses the env value: unset or unknown falls back to `report`. */
export function resolveGateMode(raw: string | undefined): LoopGateMode {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "off" || v === "report" || v === "enforce" ? v : "report";
}

/** The subset of GET /agents/:id/config the gate reads. */
export interface GateAgentConfig {
  phaseMethodology?: Record<string, string | null> | null;
}

/** Body of POST /prs/:id/gate and POST /tasks/:id/gate. */
export interface GateRequestBody {
  phase: GatePhase;
  outcome: "pass" | "miss" | "exempt";
  missing: string[];
  mode: "report" | "enforce";
  reason?: string;
  /** The dispatch's cron-run id, so a gate record links to its run. */
  runId?: string;
  /** Self-reported reasons for missed steps (adherence-reasons-6.2); miss only. */
  statedReasons?: StatedReason[];
  /** Steps the run says it did (one-shot-evidence 5.1); miss and pass only. */
  stepsRan?: StepRan[];
}

export interface GateTarget {
  kind: "pr" | "task";
  /** PR record id for `pr`, task id for `task`. */
  id: string;
}

export interface GateRun {
  phase: string;
  itemType: "task" | "pr";
  /** The PR record id (pr items) or the task id (task items). */
  recordId: string;
  telemetry: RunTelemetry | undefined;
  /** Markers rendered as text, e.g. `[silent]`, `[skip-reason:x]`. */
  markers: readonly string[];
  /** The dispatch's cron-run id, when one was created. */
  runId?: string;
  /** A [silent] run whose PR record moved, i.e. it did real work. */
  madeProgress?: boolean;
  /** The run's closing message; parsed for stated-reason lines on a miss. */
  message?: string | null;
}

export interface GateRecorderDeps {
  fetchConfig?: () => Promise<GateAgentConfig | null>;
  /** Resolves to the record the gate route returned, when available. */
  postGate: (target: GateTarget, body: GateRequestBody) => Promise<unknown>;
  /** Phase-owned enforce-mode reaction to a miss (4.3). */
  reaction?: GateReaction;
  /** Mode reader; read fresh per run. Defaults to the env var. */
  getMode?: () => string | undefined;
  requiredSteps?: Record<GatePhase, readonly RequiredStep[]>;
}

const DEFAULT_STEPS: Record<GatePhase, readonly RequiredStep[]> = {
  review: reviewStepsFile.steps as RequiredStep[],
  "dev-task": devTaskStepsFile.steps as RequiredStep[],
};

/** Builds the GET /agents/:id/config fetcher (same auth pattern as the work-queue reporter). */
export function createAgentConfigFetcher(opts: {
  apiUrl: string;
  agentId: string;
  apiKey: string;
  fetchFn?: typeof fetch;
}): () => Promise<GateAgentConfig | null> {
  const fetchFn = opts.fetchFn ?? fetch;
  return async () => {
    const res = await fetchFn(`${opts.apiUrl}/agents/${opts.agentId}/config`, {
      headers: { Authorization: `Bearer ${opts.apiKey}` },
    });
    if (!res.ok) throw new Error(`GET agent config → ${res.status}`);
    return (await res.json()) as GateAgentConfig;
  };
}

export type GateRecorder = (run: GateRun) => Promise<void>;

export function createGateRecorder(deps: GateRecorderDeps): GateRecorder {
  const getMode = deps.getMode ?? (() => process.env[DISPATCH_GATE_ENV]);
  const steps = deps.requiredSteps ?? DEFAULT_STEPS;

  return async (run) => {
    try {
      const mode = resolveGateMode(getMode());
      if (mode === "off") return;
      const bodyMode = mode === "enforce" ? "enforce" : "report";
      if (run.phase !== "review" && run.phase !== "dev-task") return;
      const phase: GatePhase = run.phase;
      if (!run.telemetry) {
        console.warn(
          `[dispatch-gate] no telemetry for ${run.recordId} — gate outcome not recorded`,
        );
        return;
      }

      let config: GateAgentConfig | null = null;
      try {
        config = (await deps.fetchConfig?.()) ?? null;
      } catch (err) {
        console.warn(
          `[dispatch-gate] config fetch failed: ${String(err)} — using defaults`,
        );
      }
      const methodology = config?.phaseMethodology ?? {};

      const result = evaluateDispatchGate({
        phase,
        mode: "shadow",
        telemetry: run.telemetry.skillUsage
          .filter((r) => r.kind === "agent")
          .map((r) => ({ subagent_type: r.name })),
        markers: run.markers,
        // Report mode judges a silent run that worked; enforce keeps exempt.
        silentMadeProgress: mode === "report" && run.madeProgress === true,
        configuredReviewTypes: parseReviewTypes(methodology.review),
        implementationType:
          methodology["dev-task"]?.trim() || DEFAULT_IMPLEMENTATION_TYPE,
        requiredSteps: steps[phase],
      });

      let body: GateRequestBody;
      if (result.kind === "skipped") return;
      if (result.kind === "miss") {
        body = {
          phase,
          outcome: "miss",
          missing: result.missing,
          mode: bodyMode,
        };
        // adherence-reasons-6.2: attach self-reported reasons. Display data
        // only; a parser failure must still post the record without them.
        try {
          const statedReasons = parseStatedReasons(run.message);
          if (statedReasons.length > 0) body.statedReasons = statedReasons;
        } catch (err) {
          console.warn(
            `[dispatch-gate] stated-reason parse failed for ${run.recordId}: ${String(err)} — recording without`,
          );
        }
      } else if (result.kind === "exempt") {
        body = {
          phase,
          outcome: "exempt",
          missing: [],
          mode: bodyMode,
          reason: result.reason,
        };
      } else {
        body = { phase, outcome: "pass", missing: [], mode: bodyMode };
      }

      if (run.runId) body.runId = run.runId;

      // one-shot-evidence 5.1: self-reported steps. Display data only; a
      // parser failure must still post the record without them.
      if (result.kind !== "exempt") {
        try {
          const stepsRan = parseStepsRan(run.message);
          if (stepsRan.length > 0) body.stepsRan = stepsRan;
        } catch (err) {
          console.warn(
            `[dispatch-gate] step-ran parse failed for ${run.recordId}: ${String(err)} — recording without`,
          );
        }
      }

      const record = await deps.postGate(
        { kind: run.itemType === "pr" ? "pr" : "task", id: run.recordId },
        body,
      );
      if (mode === "enforce" && result.kind === "miss") {
        await deps.reaction?.react({
          phase,
          recordId: run.recordId,
          missing: result.missing,
          record: record as GatedRecord | null | undefined,
        });
      }
    } catch (err) {
      console.warn(
        `[dispatch-gate] recording failed for ${run.recordId}: ${String(err)} — swallowing`,
      );
    }
  };
}
