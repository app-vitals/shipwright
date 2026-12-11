/**
 * Route-level integration test for the review report's posted-comment table
 * (adherence-platform-3.4). Real route app + real DevTaskAdherenceService with
 * injected cron-run source and injected task-store/GitHub clients (no DB).
 */

import { describe, expect, it } from "bun:test";
import { parseAdminApiKeys } from "@app-vitals/agent-admin/openapi";
import { createCodingAdminApiApp } from "./agents-api-coding.ts";
import {
  DevTaskAdherenceService,
  REQUIRED_STEPS,
} from "./dev-task-adherence.ts";

const KEY = "posted-comment-admin-key";
const auth = { Authorization: `Bearer ${KEY}` };

const usage = (name: string, model: string | null) => ({
  kind: "agent",
  name,
  invocations: 1,
  model,
});
const run = (
  id: string,
  agentId: string,
  itemId: string,
  skillUsage: ReturnType<typeof usage>[],
) => ({
  id,
  agentId,
  itemId,
  contextFingerprint: null,
  commandVariant: null,
  skillUsage,
});

const posted: Record<number, object | null> = {
  1: {
    body: "Verdict: COMMENT - one issue",
    state: "COMMENTED",
    comments: [{ body: "fix x" }],
  },
  2: {
    body: "Verdict: APPROVE - ok",
    state: "COMMENTED",
    riskRatingSet: true,
    comments: [],
  },
  3: null,
};

function makeApp() {
  const rows = [
    run("r1", "single", "o/r#1", [usage("shipwright:code-reviewer", "sonnet")]),
    run("r2", "multi", "o/r#2", [usage("shipwright:code-reviewer", "sonnet")]),
    run("r3", "single", "o/r#3", [usage("shipwright:code-reviewer", "sonnet")]),
  ];
  const service = new DevTaskAdherenceService(
    { agentCronRun: { findMany: async () => rows } } as never,
    REQUIRED_STEPS,
    {
      getPrByNumber: async (_r: string, pr: number) =>
        ({ id: `pr-${pr}` }) as never,
      getReviewSubagentType: async (agentId: string) =>
        agentId === "multi"
          ? "shipwright:code-reviewer,security:reviewer"
          : null,
      getPostedReview: async (_r: string, pr: number) =>
        (posted[pr] as never) ?? null,
    },
  );
  return createCodingAdminApiApp({
    agentService: { exists: async () => true },
    agentPhaseMethodologyService: {} as never,
    agentWorkQueueService: {} as never,
    devTaskAdherenceService: service,
    agentTokenService: { validate: async () => null },
    agentMemberService: { listByEmail: async () => [] },
    sessionSecret: "s".repeat(32),
    adminApiKeys: parseAdminApiKeys(`admin:${KEY}:*`),
  });
}

describe("review report posted-comment table (route)", () => {
  it("covers single and multi reviewer runs, flagging each gap", async () => {
    const res = await makeApp().request(
      "/agents/all/cron-runs/dev-task-adherence?command=review",
      { headers: auth },
    );
    expect(res.status).toBe(200);
    const { postedComments } = await res.json();
    const row = (id: string) =>
      postedComments.rows.find((r: { runId: string }) => r.runId === id);

    expect(row("r1")).toMatchObject({
      mode: "single",
      posted: true,
      adherent: true,
      findingCount: 1,
      reviewers: [
        { type: "shipwright:code-reviewer", model: "sonnet", findings: 1 },
      ],
    });
    // multi: no roster and no Risk line, flagged separately
    expect(row("r2").mode).toBe("multi");
    expect(row("r2").flags.map((f: { check: string }) => f.check)).toEqual([
      "roster",
      "risk",
    ]);
    expect(row("r2").reviewers[1]).toMatchObject({
      type: "security:reviewer",
      dispatched: false,
    });
    // no posted review found
    expect(row("r3")).toMatchObject({ posted: false, adherent: null });
    expect(postedComments.summary).toEqual({
      runs: 3,
      posted: 2,
      adherent: 1,
      flagged: { verdict: 0, roster: 1, risk: 1 },
    });
  });

  it("dev-task reports carry no posted-comment table", async () => {
    const res = await makeApp().request(
      "/agents/all/cron-runs/dev-task-adherence",
      { headers: auth },
    );
    expect((await res.json()).postedComments).toBeUndefined();
  });
});
