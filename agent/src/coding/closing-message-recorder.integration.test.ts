/**
 * Integration test for adherence-reasons-5.3: the REAL createLoopOrchestrator
 * drain loop + the REAL closing-message recorder + the REAL task-store client
 * (createTaskStoreClient().recordClosingMessage), with an injected fetch
 * standing in for the task-store.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ClaudeRunResult } from "@app-vitals/agent-runtime/claude";
import { FixedClock } from "@app-vitals/agent-runtime/clock";
import type { CronRunReporter } from "@app-vitals/agent-runtime/cron-run-reporter";
import { createTaskStoreClient } from "./check-helpers.ts";
import {
  CLOSING_MESSAGE_CAP,
  CLOSING_MESSAGE_TRUNCATION_MARKER,
  createClosingMessageRecorder,
} from "./closing-message-recorder.ts";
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
  {
    id: "shipwright-patch",
    name: "shipwright-patch",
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
  message: string;
  storeStatus?: number;
  phase?: "dev-task" | "review" | "patch";
}) {
  const requests: { method: string; url: string; body?: unknown }[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    requests.push({
      method: init?.method ?? "GET",
      url,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (opts.storeStatus && opts.storeStatus >= 400)
      return new Response("down", { status: opts.storeStatus });
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;

  const client = createTaskStoreClient({ fetchFn });
  let consumed = false;
  const loop = createLoopOrchestrator({
    getDevTaskCandidates: async () =>
      consumed || opts.phase !== "dev-task"
        ? []
        : [
            {
              id: "task-dev-9",
              createdAt: "2026-01-01T00:00:00Z",
            },
          ],
    getReviewCandidates: async () =>
      consumed || opts.phase === "patch" || opts.phase === "dev-task"
        ? []
        : [
            {
              id: "acme/x#9",
              age: "2026-01-01T00:00:00Z",
              phase: "review",
              commitSha: "sha",
            },
          ],
    getPatchCandidates: async () =>
      consumed || opts.phase !== "patch"
        ? []
        : [
            {
              id: "acme/x#9",
              age: "2026-01-01T00:00:00Z",
              phase: "patch" as const,
              commitSha: "sha",
            },
          ],
    claimTask: async () => true,
    claimPr: async () => ({ id: "pr-rec-9", commitSha: "sha" }),
    recordSkip: async () => {},
    resetSkip: async () => {},
    getTaskState: async () => null,
    runner: async (): Promise<ClaudeRunResult> => {
      consumed = true;
      return {
        result: opts.message,
        telemetry: { turns: 1, toolCalls: 0, skillUsage: [] },
      };
    },
    cronRunReporter: reporter,
    workQueueReporter: { async reportSnapshot() {} },
    closingMessageRecorder: createClosingMessageRecorder({
      postClosingMessage: (target, body) =>
        client.recordClosingMessage(target.kind, target.id, body),
    }),
    loopCronId: "shipwright-loop",
    clock: FixedClock(new Date("2026-07-18T00:00:00Z")),
  });
  await loop(jobs);
  return requests;
}

describe("loop closing-message recording (injected clients)", () => {
  test("one event holds the run id and the capped, scrubbed message", async () => {
    const message = `ghp_abcdefghijklmnop ${"x".repeat(CLOSING_MESSAGE_CAP + 100)}`;
    const requests = await runLoop({ message });
    const writes = requests.filter((r) => r.method !== "GET");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.url).toBe(
      "http://task-store.test/prs/pr-rec-9/closing-message",
    );
    const body = writes[0]?.body as {
      runId: string;
      phase: string;
      message: string;
    };
    expect(body.runId).toBe("run-1");
    expect(body.phase).toBe("review");
    expect(body.message).not.toContain("ghp_abcdefghijklmnop");
    expect(body.message.endsWith(CLOSING_MESSAGE_TRUNCATION_MARKER)).toBe(true);
  });

  test("patch: tagged lines are scrubbed and saved on the closing-message event", async () => {
    const requests = await runLoop({
      phase: "patch",
      message:
        "fixed\n[missed-step:6.5] skipped ghp_abcdefghijklmnop\n[missed-step:] bad",
    });
    const writes = requests.filter((r) => r.method !== "GET");
    expect(writes).toHaveLength(1);
    const body = writes[0]?.body as {
      phase: string;
      statedReasons: { step: string; reason: string }[];
    };
    expect(body.phase).toBe("patch");
    expect(body.statedReasons).toHaveLength(1);
    expect(body.statedReasons[0]?.step).toBe("6.5");
    expect(body.statedReasons[0]?.reason).not.toContain("ghp_abcdefghijklmnop");
  });

  test("patch: step-ran lines are scrubbed and saved on the closing-message event", async () => {
    const requests = await runLoop({
      phase: "patch",
      message: "fixed\n[step-ran:4c.5] pushed ghp_abcdefghijklmnop",
    });
    const writes = requests.filter((r) => r.method !== "GET");
    const body = writes[0]?.body as {
      stepsRan: { step: string; result: string }[];
    };
    expect(body.stepsRan).toHaveLength(1);
    expect(body.stepsRan[0]?.step).toBe("4c.5");
    expect(body.stepsRan[0]?.result).not.toContain("ghp_abcdefghijklmnop");
  });

  test("review: the closing message carries statedReasons and stepsRan", async () => {
    const requests = await runLoop({
      message: "x\n[missed-step:a] why\n[step-ran:b] did it",
    });
    const writes = requests.filter((r) => r.method !== "GET");
    expect(writes[0]?.url).toBe(
      "http://task-store.test/prs/pr-rec-9/closing-message",
    );
    expect(writes[0]?.body).toMatchObject({
      phase: "review",
      statedReasons: [{ step: "a", reason: "why" }],
      stepsRan: [{ step: "b", result: "did it" }],
    });
  });

  test("dev-task: tagged lines are saved on the task's closing-message event", async () => {
    const requests = await runLoop({
      phase: "dev-task",
      message:
        "done\n[missed-step:6.5] skipped ghp_abcdefghijklmnop\n[step-ran:9.5] ok",
    });
    const writes = requests.filter((r) => r.method !== "GET");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.url).toBe(
      "http://task-store.test/tasks/task-dev-9/closing-message",
    );
    const body = writes[0]?.body as {
      phase: string;
      statedReasons: { step: string; reason: string }[];
      stepsRan: { step: string; result: string }[];
    };
    expect(body.phase).toBe("dev-task");
    expect(body.statedReasons).toHaveLength(1);
    expect(body.statedReasons[0]?.step).toBe("6.5");
    expect(body.statedReasons[0]?.reason).not.toContain("ghp_abcdefghijklmnop");
    expect(body.stepsRan).toEqual([{ step: "9.5", result: "ok" }]);
  });

  test("no closing message: nothing is posted", async () => {
    const requests = await runLoop({ message: "   " });
    expect(requests.filter((r) => r.method !== "GET")).toEqual([]);
  });

  test("task-store error is swallowed and the dispatch still completes", async () => {
    const warn = console.warn;
    const warned: string[] = [];
    console.warn = (m: string) => warned.push(String(m));
    try {
      const requests = await runLoop({ message: "done", storeStatus: 500 });
      expect(
        requests.filter((r) => r.url.endsWith("/closing-message")),
      ).toHaveLength(1);
    } finally {
      console.warn = warn;
    }
    expect(warned.some((w) => w.includes("[closing-message]"))).toBe(true);
  });
});
