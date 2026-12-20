/**
 * Route-level integration test for the review report's posted-comment table.
 * Real route app + real DevTaskAdherenceService + the real task-store fetchers
 * driven by a task-store double (injected fetch). The cron-run source stands
 * in for the admin database. Every outbound request is recorded.
 */

import { describe, expect, it } from "bun:test";
import { parseAdminApiKeys } from "@app-vitals/agent-admin/openapi";
import { createCodingAdminApiApp } from "./agents-api-coding.ts";
import {
  DevTaskAdherenceService,
  REQUIRED_STEPS,
} from "./dev-task-adherence.ts";
import { createTaskStoreFetchers } from "./task-store-fetchers.ts";

const KEY = "posted-comment-admin-key";
const auth = { Authorization: `Bearer ${KEY}` };
const STORE = "http://task-store.test";
const CR = "shipwright:code-reviewer";
const SEC = "security:reviewer";

const usage = (name: string, model: string | null) => ({
  kind: "agent",
  name,
  invocations: 1,
  model,
});
const run = (id: string, agentId: string, itemId: string) => ({
  id,
  agentId,
  itemId,
  contextFingerprint: null,
  commandVariant: null,
  skillUsage: [usage(CR, "sonnet")],
});

const passes: Record<string, object[]> = {
  "pr-1": [
    {
      commitSha: "c1",
      verdict: "COMMENT",
      outcomes: [{ reviewerType: CR, model: "sonnet" }],
      findings: [{ reviewers: [CR], posted: true, commentId: "99" }],
    },
  ],
  // multi: second configured reviewer has no outcome
  "pr-2": [
    {
      commitSha: "c2",
      verdict: "APPROVE",
      outcomes: [{ reviewerType: CR, model: "sonnet" }],
      findings: [],
    },
  ],
  "pr-3": [],
};

function makeApp(requests: string[]) {
  const rows = [
    run("r1", "single", "o/r#1"),
    run("r2", "multi", "o/r#2"),
    run("r3", "single", "o/r#3"),
  ];
  const fetch = async (input: string): Promise<Response> => {
    requests.push(input);
    const url = new URL(input);
    if (url.origin !== STORE) throw new Error(`unexpected host ${url.origin}`);
    if (url.pathname === "/prs") {
      const n = url.searchParams.get("prNumber");
      return Response.json({
        prs: [{ id: `pr-${n}`, reviewedCommitSha: `c${n}` }],
      });
    }
    const m = /^\/prs\/([^/]+)\/review-passes$/.exec(url.pathname);
    if (m) return Response.json({ passes: passes[m[1]] ?? [] });
    return new Response("not found", { status: 404 });
  };
  const store = createTaskStoreFetchers({
    url: STORE,
    adminToken: "t",
    fetch: fetch as never,
  } as never);
  const service = new DevTaskAdherenceService(
    { agentCronRun: { findMany: async () => rows } } as never,
    REQUIRED_STEPS,
    {
      getPrByNumber: store.getPrByNumber,
      getReviewPasses: store.getReviewPasses,
      getReviewSubagentType: async (agentId: string) =>
        agentId === "multi" ? `${CR},${SEC}` : null,
    },
  );
  return createCodingAdminApiApp({
    agentService: { exists: async () => true, getSummary: async () => null },
    agentPhaseMethodologyService: {} as never,
    agentWorkQueueService: {} as never,
    devTaskAdherenceService: service,
    agentTokenService: { validate: async () => null },
    agentMemberService: { listByEmail: async () => [] },
    sessionSecret: "s".repeat(32),
    adminApiKeys: parseAdminApiKeys(`admin:${KEY}:*`),
  });
}

const URL_ = "/agents/all/cron-runs/dev-task-adherence?command=review";

describe("review report posted-comment table (route)", () => {
  it("scores the posted-comment check from review-pass records", async () => {
    const res = await makeApp([]).request(URL_, { headers: auth });
    expect(res.status).toBe(200);
    const { postedComments } = await res.json();
    const row = (id: string) =>
      postedComments.rows.find((r: { runId: string }) => r.runId === id);

    expect(row("r1")).toMatchObject({
      mode: "single",
      posted: true,
      adherent: true,
      comment: { status: "ran" },
      findingCount: 1,
      verdict: { status: "unmeasured" },
      roster: { status: "unmeasured" },
      risk: { status: "unmeasured" },
    });
    expect(row("r2").mode).toBe("multi");
    expect(row("r2").flags.map((f: { check: string }) => f.check)).toEqual([
      "reviewers",
    ]);
    expect(row("r3")).toMatchObject({ posted: false, adherent: null });
    expect(postedComments.summary).toEqual({
      runs: 3,
      posted: 2,
      adherent: 1,
      flagged: { verdict: 0, reviewers: 1, commentId: 0 },
    });
  });

  it("makes no request outside the task store", async () => {
    const requests: string[] = [];
    const res = await makeApp(requests).request(URL_, { headers: auth });
    expect(res.status).toBe(200);
    expect(requests.length).toBeGreaterThan(0);
    for (const r of requests) expect(new URL(r).origin).toBe(STORE);
    expect(requests.some((r) => r.includes("/review-passes"))).toBe(true);
  });

  it("dev-task reports carry no posted-comment table", async () => {
    const res = await makeApp([]).request(
      "/agents/all/cron-runs/dev-task-adherence",
      { headers: auth },
    );
    expect((await res.json()).postedComments).toBeUndefined();
  });
});
