/**
 * agent/src/coding/check-command.ts
 *
 * Candidate provider for the command phase of the shipwright-loop
 * orchestrator. Mirrors check-plan.ts: queries
 * `?kind=command&status=pending` (tasks whose body is a command for the agent
 * to run) and returns them as WorkTaskCandidate[] tagged `phase: "command"`.
 *
 * Dispatch is the plain `/shipwright:dev-command {task-id}` form — no
 * repo/session args — so, unlike plan, a missing repo/session does not
 * disqualify a task. Claiming is the orchestrator's atomic
 * `POST /tasks/{id}/claim` pre-claim (claimTask), shared with every other
 * task-type item. The command phase has no code-level env kill switch; the
 * `shipwright-command` cron toggle alone gates it.
 */

import { type Clock, SystemClock } from "@app-vitals/agent-runtime/clock";
import type { Task } from "./check-helpers.ts";
import {
  createTaskStoreClient,
  isTaskEscalatedForDispatch,
} from "./check-helpers.ts";
import type { WorkTaskCandidate } from "./work-selector.ts";

export interface CheckCommandDeps {
  /** `kind: "command"`, still-pending tasks. */
  getCommandTasks: () => Promise<Task[]>;
  clock: Clock;
  /** This agent's own task-store id. */
  agentId: string;
}

function toWorkTaskCandidate(task: Task): WorkTaskCandidate {
  return {
    id: task.id,
    createdAt: task.createdAt ?? "",
    title: task.title,
    phase: "command",
    repo: task.repo,
    session: task.session,
    priority: task.priority,
  };
}

/**
 * Collect all command-phase candidates. Returns the full pending set (minus
 * human-escalated tasks) so the selector sees the complete pool. The hitl gate
 * lives here rather than in the query for the same reason as check-plan.ts:
 * Task.hitl is nullable and the store's `?hitl=false` is a strict equality.
 */
export async function getCommandCandidates(
  deps: CheckCommandDeps,
): Promise<WorkTaskCandidate[]> {
  const tasks = await deps.getCommandTasks();
  const candidates: WorkTaskCandidate[] = [];
  for (const task of tasks) {
    if (isTaskEscalatedForDispatch(task)) {
      console.warn(
        `[check-command] skipping ${task.id} — escalated to a human (hitl/blocked), not eligible for autonomous dispatch`,
      );
      continue;
    }
    candidates.push(toWorkTaskCandidate(task));
  }
  return candidates;
}

/** The task-store query that defines the command pool. */
export function buildCommandTaskQuery(): URLSearchParams {
  return new URLSearchParams({
    kind: "command",
    status: "pending",
  });
}

export function buildProductionDeps(): CheckCommandDeps {
  const client = createTaskStoreClient();
  const agentId = (process.env.SHIPWRIGHT_AGENT_ID ?? "").trim();
  if (!agentId) {
    process.stderr.write("error: SHIPWRIGHT_AGENT_ID is required\n");
    process.exit(1);
  }

  return {
    getCommandTasks: () => client.query(buildCommandTaskQuery()),
    clock: SystemClock(),
    agentId,
  };
}
