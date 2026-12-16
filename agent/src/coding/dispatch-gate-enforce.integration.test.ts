/**
 * Integration test for review-dispatch-gate-4.3: the REAL loop drain +
 * REAL gate recorder + REAL phase-owned reaction + REAL task-store client,
 * with injected task-store fetch and an injected GitHub client. Proves what
 * enforce mode does on a first and second miss.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ClaudeRunResult } from "@app-vitals/agent-runtime/claude";
import { FixedClock } from "@app-vitals/agent-runtime/clock";
import type { CronRunReporter } from "@app-vitals/agent-runtime/cron-run-reporter";
import { createTaskStoreClient } from "./check-helpers.ts";
import {
  createGateReaction,
  type GateGithubClient,
  type GateGithubReview,
} from "./dispatch-gate-reaction.ts";
import { createGateRecorder } from "./dispatch-gate-recorder.ts";
import type { CronJobLike } from "./loop-cron-classifier.ts";
import { createLoopOrchestrator } from "./loop-orchestrator.ts";

const reporter: CronRunReporter = {
  async createRun() {
    return "run-1";
  },
  async completeRun() {},
  async skipRun() {},
  async recordProgress() {},
  async recordSessionId() {},
};

let saved: { url?: string; token?: string };
beforeEach(() => {
  saved = {
    url: process.env.SHIPWRIGHT_TASK_STORE_URL,
    token: process.env.SHIPWRIGHT_TASK_STORE_TOKEN,
  };
  process.env.SHIPWRIGHT_TASK_STORE_URL = "http://task-store.test";
  process.env.SHIPWRIGHT_TASK_STORE_TOKEN = "t";
});
afterEach(() => {
  for (const [k, v] of [
    ["SHIPWRIGHT_TASK_STORE_URL", saved.url],
    ["SHIPWRIGHT_TASK_STORE_TOKEN", saved.token],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function setup(gateResponse: Record<string, unknown>) {
  const gateBodies: unknown[] = [];
  const ghCalls: string[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    if (url.endsWith("/gate")) {
      gateBodies.push(JSON.parse(String(init?.body)));
      return Response.json(gateResponse);
    }
    return Response.json({});
  }) as unknown as typeof fetch;
  return { gateBodies, ghCalls, fetchFn };
}

function github(
  reviews: GateGithubReview[],
  calls: string[],
): GateGithubClient {
  return {
    async getCurrentLogin() {
      return "doc-bot";
    },
    async listReviews() {
      return reviews;
    },
    async dismissReview(_r, _n, id, message) {
      calls.push(`dismiss:${id}:${message}`);
    },
    async commentOnPr(_r, _n, body) {
      calls.push(`comment:${body}`);
    },
  };
}

async function runReview(opts: {
  gateResponse: Record<string, unknown>;
  reviews: GateGithubReview[];
}) {
  const s = setup(opts.gateResponse);
  const client = createTaskStoreClient({ fetchFn: s.fetchFn });
  // The gate recorder needs the code-reviewer type configured as required.
  const reaction = createGateReaction({
    github: github(opts.reviews, s.ghCalls),
  });
  const jobs: CronJobLike[] = [
    {
      id: "shipwright-review",
      name: "shipwright-review",
      enabled: true,
      parentCronId: "shipwright-loop",
    },
  ];
  let consumed = false;
  const loop = createLoopOrchestrator({
    getDevTaskCandidates: async () => [],
    getReviewCandidates: async () =>
      consumed
        ? []
        : [
            {
              id: "acme/x#9",
              age: "2026-01-01T00:00:00Z",
              phase: "review",
              commitSha: "sha",
            },
          ],
    getPatchCandidates: async () => [],
    claimTask: async () => true,
    claimPr: async () => ({ id: "pr-rec-9", commitSha: "sha" }),
    recordSkip: async () => {},
    resetSkip: async () => {},
    getTaskState: async () => null,
    runner: async (): Promise<ClaudeRunResult> => {
      consumed = true;
      return {
        result: "done",
        telemetry: { turns: 1, toolCalls: 0, skillUsage: [] },
      };
    },
    cronRunReporter: reporter,
    workQueueReporter: { async reportSnapshot() {} },
    gateRecorder: createGateRecorder({
      getMode: () => "enforce",
      postGate: (t, b) => client.recordGate(t.kind, t.id, b),
      reaction,
    }),
    loopCronId: "shipwright-loop",
    clock: FixedClock(new Date("2026-07-18T00:00:00Z")),
  });
  await loop(jobs);
  return s;
}

const pr = (over: Record<string, unknown>) => ({
  id: "pr-rec-9",
  repo: "acme/x",
  prNumber: 9,
  reviewState: "pending",
  gateMissCount: 1,
  blocked: false,
  ...over,
});

describe("enforce mode: review miss", () => {
  test("first miss on an approval dismisses it; record returns to pending", async () => {
    const s = await runReview({
      gateResponse: pr({}),
      reviews: [
        { id: 5, state: "APPROVED", login: "doc-bot", submittedAt: "1" },
      ],
    });
    expect(s.gateBodies).toEqual([
      {
        phase: "review",
        outcome: "miss",
        missing: ["shipwright:code-reviewer"],
        mode: "enforce",
        runId: "run-1",
      },
    ]);
    expect(s.ghCalls).toHaveLength(1);
    expect(s.ghCalls[0]).toStartWith("dismiss:5:");
    expect(s.ghCalls[0]).toContain("shipwright:code-reviewer");
  });

  test("first miss on a comment-type review posts exactly one comment, dismisses nothing", async () => {
    const s = await runReview({
      gateResponse: pr({}),
      reviews: [
        { id: 6, state: "COMMENTED", login: "doc-bot", submittedAt: "1" },
      ],
    });
    expect(s.ghCalls).toHaveLength(1);
    expect(s.ghCalls[0]).toStartWith("comment:");
    expect(s.ghCalls.some((c) => c.startsWith("dismiss"))).toBe(false);
  });

  test("second consecutive miss blocks via the route and takes no GitHub action", async () => {
    const s = await runReview({
      gateResponse: pr({
        gateMissCount: 2,
        blocked: true,
        blockedReason:
          "gate: review missing shipwright:code-reviewer (2 consecutive misses; no further automatic attempt)",
      }),
      reviews: [
        { id: 5, state: "APPROVED", login: "doc-bot", submittedAt: "1" },
      ],
    });
    expect(s.gateBodies).toHaveLength(1);
    expect(s.ghCalls).toEqual([]);
  });
});
