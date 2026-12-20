/**
 * admin/src/coding/dev-task-adherence-gate.integration.test.ts
 * Route-level integration test for the adherence report's gate section
 * (review-dispatch-gate-3.5). Drives the real route app and the real
 * DevTaskAdherenceService with an injected cron-run source and injected
 * task-store fetchers, so it needs no database.
 */

import { describe, expect, it } from "bun:test";
import { parseAdminApiKeys } from "@app-vitals/agent-admin/openapi";
import { createCodingAdminApiApp } from "./agents-api-coding.ts";
import {
  DevTaskAdherenceService,
  REQUIRED_STEPS,
} from "./dev-task-adherence.ts";

const KEY = "gate-test-admin-key";
const auth = { Authorization: `Bearer ${KEY}` };

const usage = (name: string, invocations = 1) => ({
  kind: "agent",
  name,
  invocations,
});

const run = (
  id: string,
  agentId: string,
  itemId: string,
  skillUsage: ReturnType<typeof usage>[] = [],
) => ({
  id,
  agentId,
  itemId,
  contextFingerprint: null,
  commandVariant: null,
  skillUsage,
});

const gateEvent = (phase: string, outcome: string) => ({
  field: "gate",
  method: "recordGate",
  newValue: JSON.stringify({
    phase,
    outcome,
    missing: outcome === "miss" ? ["shipwright:code-reviewer"] : [],
    mode: "report",
  }),
});

function makeApp(rows: unknown[], fetchers: object) {
  const service = new DevTaskAdherenceService(
    { agentCronRun: { findMany: async () => rows } } as never,
    REQUIRED_STEPS,
    fetchers,
  );
  return createCodingAdminApiApp({
    agentService: {
      exists: async () => true,
      getSummary: async (id: string) => ({
        id,
        name: id,
        selfHosted: false,
        specialty: "coding",
        accountId: "acct-1",
      }),
    },
    agentPhaseMethodologyService: {} as never,
    agentWorkQueueService: {} as never,
    devTaskAdherenceService: service,
    agentTokenService: { validate: async () => null },
    agentMemberService: { listByEmail: async () => [] },
    sessionSecret: "s".repeat(32),
    adminApiKeys: parseAdminApiKeys(`admin:${KEY}:*`),
  });
}

describe("adherence report gate section (route)", () => {
  it("dev-task: returns counts and miss rate per phase and per agent", async () => {
    const rows = [
      run("r1", "agent-a", "T-1"),
      run("r2", "agent-a", "T-2"),
      run("r3", "agent-b", "T-3"),
      run("r4", "agent-b", "T-4"),
      run("r5", "agent-b", "T-5"),
    ];
    const events: Record<string, object[]> = {
      "T-1": [gateEvent("dev-task", "pass")],
      "T-2": [gateEvent("dev-task", "miss")],
      "T-3": [gateEvent("dev-task", "exempt")],
      "T-4": [],
    };
    const app = makeApp(rows, {
      getTaskEvents: async (id: string) => {
        if (id === "T-5") throw new Error("task-store down");
        return events[id] ?? [];
      },
    });
    const res = await app.request("/agents/all/cron-runs/dev-task-adherence", {
      headers: auth,
    });
    expect(res.status).toBe(200);
    const { gate } = await res.json();
    expect(gate.counts).toEqual({ pass: 1, miss: 1, exempt: 1, unrecorded: 2 });
    expect(gate.missRate).toBe(0.5);
    expect(gate.byPhase).toHaveLength(1);
    expect(gate.byPhase[0]).toMatchObject({ phase: "dev-task", missRate: 0.5 });
    const a = gate.byAgent.find(
      (x: { agentId: string }) => x.agentId === "agent-a",
    );
    const b = gate.byAgent.find(
      (x: { agentId: string }) => x.agentId === "agent-b",
    );
    expect(a.counts).toEqual({ pass: 1, miss: 1, exempt: 0, unrecorded: 0 });
    expect(a.missRate).toBe(0.5);
    expect(b.counts).toEqual({ pass: 0, miss: 0, exempt: 1, unrecorded: 2 });
    expect(b.missRate).toBeNull();
  });

  it("review: reads PR events by PR record id and reports the verifier separately", async () => {
    const rows = [
      run("r1", "agent-a", "o/r#1", [
        usage("shipwright:code-reviewer", 2),
        usage("shipwright:finding-verifier"),
      ]),
      run("r2", "agent-a", "o/r#2", [usage("shipwright:code-reviewer")]),
    ];
    const app = makeApp(rows, {
      getPrByNumber: async (_repo: string, pr: number) => ({ id: `pr-${pr}` }),
      getPrEvents: async (id: string) => [
        gateEvent("review", id === "pr-1" ? "pass" : "miss"),
      ],
    });
    const res = await app.request(
      "/agents/all/cron-runs/dev-task-adherence?command=review",
      { headers: auth },
    );
    expect(res.status).toBe(200);
    const { gate } = await res.json();
    expect(gate.counts).toEqual({ pass: 1, miss: 1, exempt: 0, unrecorded: 0 });
    expect(gate.byPhase[0].phase).toBe("review");
    expect(gate.verifier).toEqual({ ran: 1, notRan: 1, multiReviewerRuns: 1 });
  });

  it("self-serve route carries the gate section too", async () => {
    const app = makeApp([run("r1", "agent-a", "T-1")], {});
    const res = await app.request("/agents/agent-a/dev-task-adherence", {
      headers: auth,
    });
    expect(res.status).toBe(200);
    expect((await res.json()).gate.counts.unrecorded).toBe(1);
  });
});
