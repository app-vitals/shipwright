/**
 * agent/src/coding/check-command.unit.test.ts
 *
 * Unit tests for getCommandCandidates() — the candidate provider for the
 * command loop phase (`kind: "command"` tasks dispatched as
 * `/shipwright:dev-command {task-id}`). Mirrors check-plan.unit.test.ts.
 */

import { describe, expect, test } from "bun:test";
import { FixedClock } from "@app-vitals/agent-runtime/clock";
import {
  buildCommandTaskQuery,
  type CheckCommandDeps,
  getCommandCandidates,
} from "./check-command.ts";
import type { Task } from "./check-helpers.ts";

const MY_AGENT_ID = "agent-mine";

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "CMD-1",
    title: "Run the thing",
    status: "pending",
    assignee: MY_AGENT_ID,
    createdAt: "2026-05-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeDeps(commandTasks: Task[] = []): CheckCommandDeps {
  return {
    getCommandTasks: async () => commandTasks,
    clock: FixedClock(new Date("2026-05-31T16:00:00Z")),
    agentId: MY_AGENT_ID,
  };
}

describe("getCommandCandidates", () => {
  test("returns empty array when the queue is empty", async () => {
    expect(await getCommandCandidates(makeDeps([]))).toEqual([]);
  });

  test('returns a single candidate tagged phase "command"', async () => {
    const result = await getCommandCandidates(
      makeDeps([makeTask({ repo: "acme/x", session: "s" })]),
    );
    expect(result).toEqual([
      {
        id: "CMD-1",
        title: "Run the thing",
        createdAt: "2026-05-01T00:00:00.000Z",
        phase: "command",
        repo: "acme/x",
        session: "s",
        priority: undefined,
      },
    ]);
  });

  test("returns all candidates (no early return)", async () => {
    const result = await getCommandCandidates(
      makeDeps([makeTask({ id: "CMD-1" }), makeTask({ id: "CMD-2" })]),
    );
    expect(result.map((c) => c.id)).toEqual(["CMD-1", "CMD-2"]);
  });

  test("does not require repo or session", async () => {
    const result = await getCommandCandidates(makeDeps([makeTask()]));
    expect(result).toHaveLength(1);
  });

  test("defaults a missing createdAt to the empty string", async () => {
    const result = await getCommandCandidates(
      makeDeps([makeTask({ createdAt: undefined })]),
    );
    expect(result[0]?.createdAt).toBe("");
  });

  test("drops a hitl:true task", async () => {
    const result = await getCommandCandidates(
      makeDeps([
        makeTask({ id: "CMD-1", hitl: true }),
        makeTask({ id: "CMD-2" }),
      ]),
    );
    expect(result.map((c) => c.id)).toEqual(["CMD-2"]);
  });

  test("keeps hitl:false and hitl:null tasks", async () => {
    const result = await getCommandCandidates(
      makeDeps([
        makeTask({ id: "CMD-1", hitl: false }),
        makeTask({ id: "CMD-2", hitl: null as unknown as undefined }),
      ]),
    );
    expect(result.map((c) => c.id)).toEqual(["CMD-1", "CMD-2"]);
  });

  test("drops a status:blocked task", async () => {
    const result = await getCommandCandidates(
      makeDeps([
        makeTask({ id: "CMD-1", status: "blocked" }),
        makeTask({ id: "CMD-2" }),
      ]),
    );
    expect(result.map((c) => c.id)).toEqual(["CMD-2"]);
  });
});

describe("buildCommandTaskQuery", () => {
  test("asks for kind=command, status=pending only", () => {
    const q = buildCommandTaskQuery();
    expect(q.get("kind")).toBe("command");
    expect(q.get("status")).toBe("pending");
    expect([...q.keys()].sort()).toEqual(["kind", "status"]);
  });
});
