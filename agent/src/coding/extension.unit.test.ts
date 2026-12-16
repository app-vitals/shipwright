/**
 * agent/src/coding/extension.unit.test.ts
 *
 * Wiring test: the coding extension registers the cron PR label pass on the
 * shared periodic-pass list.
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { AgentExtensionContext } from "@app-vitals/agent-runtime/agent-extension";
import * as realLoopOrchestrator from "./loop-orchestrator.ts";

// Capture the real module before mocking so it can be restored for other files.
const realGetter = realLoopOrchestrator.createLoopOrchestratorGetter;
const orchestratorSpy = mock(async (_jobs: unknown) => {
  releaseCallsAtFirstDispatch ??= [...fetchCalls];
});
let releaseCallsAtFirstDispatch: string[] | undefined;
let fetchCalls: string[] = [];
mock.module("./loop-orchestrator.ts", () => ({
  ...realLoopOrchestrator,
  createLoopOrchestratorGetter: () => async () => orchestratorSpy,
}));
afterAll(() => {
  mock.module("./loop-orchestrator.ts", () => ({
    ...realLoopOrchestrator,
    createLoopOrchestratorGetter: realGetter,
  }));
});

const { createCodingExtension } = await import("./extension.ts");

describe("createCodingExtension periodicPasses", () => {
  test("registers the pr-cron-labels pass with its log prefix", () => {
    const ctx = {
      config: { shipwright: {} },
    } as unknown as AgentExtensionContext;
    const passes = createCodingExtension(ctx).periodicPasses ?? [];
    const pass = passes.find((p) => p.name === "pr-cron-labels");
    expect(pass?.logPrefix).toBe("[pr-cron-labels]");
    expect(typeof pass?.run).toBe("function");
  });

  test("registers the worktree-finished-pr-cleanup pass", () => {
    const ctx = {
      config: { shipwright: {} },
    } as unknown as AgentExtensionContext;
    const passes = createCodingExtension(ctx).periodicPasses ?? [];
    const pass = passes.find((p) => p.name === "worktree-finished-pr-cleanup");
    expect(pass?.logPrefix).toBe("[worktree-finished-pr-cleanup]");
  });

  test("keeps the pre-existing passes registered", () => {
    const ctx = {
      config: { shipwright: {} },
    } as unknown as AgentExtensionContext;
    const names = (createCodingExtension(ctx).periodicPasses ?? []).map(
      (p) => p.name,
    );
    expect(names).toEqual(
      expect.arrayContaining(["pr-state", "review-state", "pr-census"]),
    );
  });
});

describe("createCodingExtension dispatchLoop start-up claim release", () => {
  const saved = {
    url: process.env.SHIPWRIGHT_TASK_STORE_URL,
    token: process.env.SHIPWRIGHT_TASK_STORE_TOKEN,
  };
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    process.env.SHIPWRIGHT_TASK_STORE_URL = "http://task-store.test";
    process.env.SHIPWRIGHT_TASK_STORE_TOKEN = "test-token";
    fetchCalls = [];
    releaseCallsAtFirstDispatch = undefined;
    orchestratorSpy.mockClear();
    // A pre-start orphan: claimed and last heartbeat an hour before boot.
    const old = new Date(Date.now() - 3_600_000).toISOString();
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? "GET";
      fetchCalls.push(`${method} ${u.pathname}`);
      if (method === "GET" && u.pathname === "/tasks") {
        return Response.json({
          tasks: [
            {
              id: "t-orphan",
              status: "in_progress",
              claimedBy: "agent-a",
              claimedAt: old,
              heartbeatAt: old,
            },
          ],
          nextCursor: null,
        });
      }
      if (method === "GET" && u.pathname === "/tasks/t-orphan") {
        return Response.json({
          id: "t-orphan",
          status: "in_progress",
          claimedBy: "agent-a",
          claimedAt: old,
          heartbeatAt: old,
        });
      }
      if (method === "GET") return Response.json({ prs: [], nextCursor: null });
      return Response.json({});
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const [k, v] of [
      ["SHIPWRIGHT_TASK_STORE_URL", saved.url],
      ["SHIPWRIGHT_TASK_STORE_TOKEN", saved.token],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  function ext(agentId?: string) {
    return createCodingExtension({
      config: { shipwright: { agentId } },
    } as unknown as AgentExtensionContext);
  }

  test("releases the orphan claim before the first orchestrator dispatch", async () => {
    await ext("agent-a").dispatchLoop?.("loop-cron");
    expect(orchestratorSpy).toHaveBeenCalledTimes(1);
    expect(releaseCallsAtFirstDispatch).toContain(
      "POST /tasks/t-orphan/release",
    );
  });

  test("an empty agentId skips the release and makes no task-store calls", async () => {
    await ext("").dispatchLoop?.("loop-cron");
    expect(orchestratorSpy).toHaveBeenCalledTimes(1);
    expect(fetchCalls).toEqual([]);
  });
});
