/**
 * Integration test for review-dispatch-gate-3.4: the REAL createLoopOrchestrator
 * drain loop + the REAL gate recorder + the REAL task-store client
 * (createTaskStoreClient().recordGate), with an injected fetch standing in for
 * the task-store and admin API. Proves a report-mode miss POSTs exactly one
 * gate outcome and issues no other write.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { ClaudeRunResult } from "@app-vitals/agent-runtime/claude";
import { FixedClock } from "@app-vitals/agent-runtime/clock";
import type { CronRunReporter } from "@app-vitals/agent-runtime/cron-run-reporter";
import { createTaskStoreClient } from "./check-helpers.ts";
import {
  type ClosingMessageRecorder,
  createClosingMessageRecorder,
} from "./closing-message-recorder.ts";
import {
  type GateReaction,
  createGateReaction,
} from "./dispatch-gate-reaction.ts";
import {
  createAgentConfigFetcher,
  createGateRecorder,
} from "./dispatch-gate-recorder.ts";
import type { CronJobLike } from "./loop-cron-classifier.ts";
import { createLoopOrchestrator } from "./loop-orchestrator.ts";

const jobs: CronJobLike[] = [
  {
    id: "shipwright-dev-task",
    name: "shipwright-dev-task",
    enabled: true,
    parentCronId: "shipwright-loop",
  },
  {
    id: "shipwright-review",
    name: "shipwright-review",
    enabled: true,
    parentCronId: "shipwright-loop",
  },
];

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

async function runLoop(opts: {
  mode: string;
  configOk: boolean;
  message?: string;
  phase?: "dev-task" | "review";
  closingMessageRecorder?: ClosingMessageRecorder;
  onRun?: () => void;
  reaction?: GateReaction;
  gateResponse?: Record<string, unknown>;
}) {
  const phase = opts.phase ?? "review";
  const requests: { method: string; url: string; body?: unknown }[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    requests.push({
      method: init?.method ?? "GET",
      url,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (url.endsWith("/config")) {
      return opts.configOk
        ? Response.json({
            phaseMethodology: { review: "shipwright:code-reviewer" },
          })
        : new Response("down", { status: 503 });
    }
    if (url.endsWith("/gate") && opts.gateResponse) {
      return Response.json(opts.gateResponse);
    }
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;

  const client = createTaskStoreClient({ fetchFn });
  const gateRecorder = createGateRecorder({
    getMode: () => opts.mode,
    fetchConfig: createAgentConfigFetcher({
      apiUrl: "http://admin.test",
      agentId: "ag1",
      apiKey: "k",
      fetchFn,
    }),
    postGate: (target, body) => client.recordGate(target.kind, target.id, body),
    reaction: opts.reaction,
  });

  let consumed = false;
  const loop = createLoopOrchestrator({
    getDevTaskCandidates: async () =>
      consumed || phase !== "dev-task"
        ? []
        : [
            {
              id: "task-dev-9",
              createdAt: "2026-01-01T00:00:00Z",
            },
          ],
    getReviewCandidates: async () =>
      consumed || phase !== "review"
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
      opts.onRun?.();
      // Reviewer was never dispatched: empty telemetry.
      return {
        result: opts.message ?? "done",
        telemetry: { turns: 1, toolCalls: 0, skillUsage: [] },
      };
    },
    cronRunReporter: reporter,
    workQueueReporter: { async reportSnapshot() {} },
    gateRecorder,
    closingMessageRecorder: opts.closingMessageRecorder,
    loopCronId: "shipwright-loop",
    clock: FixedClock(new Date("2026-07-18T00:00:00Z")),
  });
  await loop(jobs);
  return requests;
}

describe("loop gate recording (injected clients)", () => {
  test("dev-task report mode: a miss POSTs one gate outcome, no PATCH/PUT, no retry", async () => {
    const reaction = createGateReaction({});
    let runs = 0;
    const requests = await runLoop({
      mode: "report",
      configOk: true,
      phase: "dev-task",
      onRun: () => runs++,
      reaction,
      // A first-miss count would queue a retry if the mode did not stop it.
      gateResponse: { gateMissCount: 1 },
    });
    const writes = requests.filter((r) => r.method !== "GET");
    expect(writes).toEqual([
      {
        method: "POST",
        url: "http://task-store.test/tasks/task-dev-9/gate",
        body: expect.objectContaining({
          phase: "dev-task",
          outcome: "miss",
          mode: "report",
          runId: "run-1",
        }),
      },
    ]);
    expect(reaction.takeRetryPrompt("task-dev-9")).toBeUndefined();
    expect(runs).toBe(1);
  });

  test("a throwing closing-message recorder leaves the gate record and run result unchanged", async () => {
    const completeRun = spyOn(reporter, "completeRun");
    const warn = console.warn;
    const warned: string[] = [];
    console.warn = (m: string) => warned.push(String(m));
    try {
      const opts = { mode: "report", configOk: true };
      const baseline = await runLoop(opts);
      const baselineRuns = completeRun.mock.calls.splice(0);
      const requests = await runLoop({
        ...opts,
        closingMessageRecorder: async () => {
          throw new Error("recorder down");
        },
      });
      expect(requests).toEqual(baseline);
      expect(baselineRuns).toHaveLength(1);
      expect(completeRun.mock.calls).toEqual(baselineRuns);
    } finally {
      console.warn = warn;
      completeRun.mockRestore();
    }
    expect(warned.some((w) => w.includes("[closing-message]"))).toBe(true);
  });

  test.each([
    { outcome: "miss", tail: "" },
    {
      outcome: "exempt",
      tail: "\n[skip-reason:dev-task:deferred:x]\n[silent]",
    },
  ])(
    "dev-task $outcome: tagged lines still reach the closing-message event",
    async ({ outcome, tail }) => {
      const events: unknown[] = [];
      const requests = await runLoop({
        mode: "report",
        configOk: true,
        phase: "dev-task",
        message: `done\n[missed-step:6.5] why\n[step-ran:7] met=1${tail}`,
        closingMessageRecorder: createClosingMessageRecorder({
          postClosingMessage: async (_target, body) => {
            events.push(body);
          },
        }),
      });
      const gate = requests.filter((r) => r.url.endsWith("/gate"));
      expect(gate[0]?.body).toMatchObject({ outcome });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        statedReasons: [{ step: "6.5", reason: "why" }],
        stepsRan: [{ step: "7", result: "met=1" }],
      });
    },
  );

  test("report mode: a miss POSTs one gate outcome and writes nothing else", async () => {
    const requests = await runLoop({ mode: "report", configOk: true });
    const writes = requests.filter((r) => r.method !== "GET");
    expect(writes).toEqual([
      {
        method: "POST",
        url: "http://task-store.test/prs/pr-rec-9/gate",
        body: {
          phase: "review",
          outcome: "miss",
          missing: ["shipwright:code-reviewer"],
          mode: "report",
          runId: "run-1",
        },
      },
    ]);
    expect(
      requests.some((r) => r.method === "PATCH" || r.method === "PUT"),
    ).toBe(false);
  });

  test("off mode: no config fetch and no gate POST", async () => {
    const requests = await runLoop({ mode: "off", configOk: true });
    expect(requests).toEqual([]);
  });

  test("config fetch failure still records the outcome", async () => {
    const warn = console.warn;
    console.warn = () => {};
    try {
      const requests = await runLoop({ mode: "report", configOk: false });
      const gate = requests.filter((r) => r.url.endsWith("/gate"));
      expect(gate).toHaveLength(1);
      expect(gate[0]?.body).toMatchObject({
        missing: ["shipwright:code-reviewer"],
      });
    } finally {
      console.warn = warn;
    }
  });
});

describe("loop gate recording: stated reasons (adherence-reasons-6.2)", () => {
  test("a tagged line for a missed step lands on the gate record", async () => {
    const requests = await runLoop({
      mode: "report",
      configOk: true,
      message:
        "done\n[missed-step:shipwright:code-reviewer] ran out of time ghp_abcdefghijklmnop",
    });
    const gate = requests.filter((r) => r.url.endsWith("/gate"));
    expect(gate).toHaveLength(1);
    const body = gate[0]?.body as {
      outcome: string;
      missing: string[];
      statedReasons: { step: string; reason: string }[];
    };
    expect(body.outcome).toBe("miss");
    expect(body.missing).toEqual(["shipwright:code-reviewer"]);
    expect(body.statedReasons).toHaveLength(1);
    expect(body.statedReasons[0]?.step).toBe("shipwright:code-reviewer");
    expect(body.statedReasons[0]?.reason).toContain("ran out of time");
    expect(body.statedReasons[0]?.reason).not.toContain("ghp_abcdefghijklmnop");
  });

  test("a step-ran line lands on the gate record as stepsRan", async () => {
    const requests = await runLoop({
      mode: "report",
      configOk: true,
      message: "done\n[step-ran:9.5] no unaddressed findings",
    });
    const gate = requests.filter((r) => r.url.endsWith("/gate"));
    expect(gate).toHaveLength(1);
    expect(gate[0]?.body).toMatchObject({
      stepsRan: [{ step: "9.5", result: "no unaddressed findings" }],
    });
  });

  test("a malformed line is ignored; the gate record is still written", async () => {
    const requests = await runLoop({
      mode: "report",
      configOk: true,
      message: "done\n[missed-step:] \n[missed-step:x]",
    });
    const gate = requests.filter((r) => r.url.endsWith("/gate"));
    expect(gate).toHaveLength(1);
    expect(gate[0]?.body).toEqual({
      phase: "review",
      outcome: "miss",
      missing: ["shipwright:code-reviewer"],
      mode: "report",
      runId: "run-1",
    });
  });
});
