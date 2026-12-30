/**
 * agent/src/coding/extension.integration.test.ts
 *
 * dispatchLoop start-up claim release, against a real Bun.serve task-store
 * stub. The orchestrator is injected through createCodingExtension's
 * `createOrchestrator` seam. No mock.module(), no global.fetch override.
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import type { AgentExtensionContext } from "@app-vitals/agent-runtime/agent-extension";
import { agentReposRef } from "@app-vitals/agent-runtime/agent-repos-ref";
import {
  GhAuthError,
  GhNoTokenError,
} from "@app-vitals/agent-runtime/gh-helpers";
import {
  createScheduledRunGate,
  createTestConditions,
} from "./__fixtures__/runtime-conditions.ts";
import { getReviewCandidates } from "./check-review.ts";
import { createCodingExtension } from "./extension.ts";
import { createLoopOrchestrator } from "./loop-orchestrator.ts";

const OLD = new Date(Date.now() - 3_600_000).toISOString();
const orphan = {
  id: "t-orphan",
  status: "in_progress",
  claimedBy: "agent-a",
  claimedAt: OLD,
  heartbeatAt: OLD,
};

let calls: string[] = [];
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      calls.push(`${req.method} ${u.pathname}`);
      if (req.method === "GET" && u.pathname === "/tasks") {
        return Response.json({ tasks: [orphan], nextCursor: null });
      }
      if (req.method === "GET" && u.pathname === "/tasks/t-orphan") {
        return Response.json(orphan);
      }
      if (req.method === "GET") {
        return Response.json({ prs: [], nextCursor: null });
      }
      return Response.json({});
    },
  });
});

afterAll(() => server.stop(true));

const saved = {
  url: process.env.SHIPWRIGHT_TASK_STORE_URL,
  token: process.env.SHIPWRIGHT_TASK_STORE_TOKEN,
};

afterEach(() => {
  for (const [k, v] of [
    ["SHIPWRIGHT_TASK_STORE_URL", saved.url],
    ["SHIPWRIGHT_TASK_STORE_TOKEN", saved.token],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function setup(agentId: string) {
  calls = [];
  process.env.SHIPWRIGHT_TASK_STORE_URL = `http://localhost:${server.port}`;
  process.env.SHIPWRIGHT_TASK_STORE_TOKEN = "test-token";
  let dispatches = 0;
  let callsAtFirstDispatch: string[] | undefined;
  const ext = createCodingExtension(
    { config: { shipwright: { agentId } } } as unknown as AgentExtensionContext,
    {
      createOrchestrator: (async () => async () => {
        dispatches++;
        callsAtFirstDispatch ??= [...calls];
      }) as never,
      tickOffset: { offsetMs: 0 },
    },
  );
  return {
    ext,
    dispatches: () => dispatches,
    callsAtFirstDispatch: () => callsAtFirstDispatch,
  };
}

describe("createCodingExtension dispatchLoop start-up claim release", () => {
  test("releases the orphan claim before the first orchestrator dispatch", async () => {
    const h = setup("agent-a");
    await h.ext.dispatchLoop?.("loop-cron");
    expect(h.dispatches()).toBe(1);
    expect(h.callsAtFirstDispatch()).toContain("POST /tasks/t-orphan/release");
  });

  test("an empty agentId skips the release and makes no task-store calls", async () => {
    const h = setup("");
    await h.ext.dispatchLoop?.("loop-cron");
    expect(h.dispatches()).toBe(1);
    expect(calls).toEqual([]);
  });
});

describe("createCodingExtension dispatchLoop GitHub rate-limit backoff", () => {
  test("records one skipped run and makes no calls until the reset", async () => {
    calls = [];
    process.env.SHIPWRIGHT_TASK_STORE_URL = `http://localhost:${server.port}`;
    process.env.SHIPWRIGHT_TASK_STORE_TOKEN = "test-token";
    let dispatches = 0;
    let t = 5_000_000;
    const created: unknown[][] = [];
    const skipped: unknown[][] = [];
    const counts: unknown[][] = [];
    const warns: string[] = [];
    const ext = createCodingExtension(
      {
        config: { shipwright: { agentId: "agent-a" } },
        cronRunReporter: {
          createRun: async (...a: unknown[]) => {
            created.push(a);
            return "run-9";
          },
          skipRun: async (...a: unknown[]) => {
            skipped.push(a);
          },
        },
        sentryClient: {
          captureException: () => {
            throw new Error("must not capture an exception");
          },
          metrics: { count: (...a: unknown[]) => counts.push(a) },
        },
      } as unknown as AgentExtensionContext,
      {
        createOrchestrator: (async () => async () => {
          dispatches++;
          throw new Error("GraphQL: API rate limit already exceeded for user");
        }) as never,
        tickOffset: { offsetMs: 0 },
        ghGuard: {
          now: () => t,
          random: () => 0,
          warn: (m) => warns.push(m),
          getRateLimitReset: async () => t + 120_000,
        },
      },
    );
    await ext.dispatchLoop?.("loop-cron");
    expect(dispatches).toBe(1);
    expect(created).toHaveLength(1);
    expect(created[0]?.[0]).toBe("loop-cron");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.[1]).toBe("run-9");
    expect(skipped[0]?.[3]).toBe(
      `gh:rate-limited until ${new Date(t + 120_000).toISOString()}`,
    );
    expect(counts).toEqual([
      [
        "gh_rate_limited",
        1,
        { attributes: { agent_id: "agent-a", owner: "unknown" } },
      ],
    ]);
    expect(warns).toHaveLength(1);

    const callsAfterFirst = calls.length;
    await ext.dispatchLoop?.("loop-cron");
    await ext.dispatchLoop?.("loop-cron");
    expect(dispatches).toBe(1);
    expect(calls).toHaveLength(callsAfterFirst);
    expect(created).toHaveLength(1);

    t += 120_000;
    await ext.dispatchLoop?.("loop-cron");
    expect(dispatches).toBe(2);
  });
});

describe("createCodingExtension dispatchLoop GitHub conditions", () => {
  const HOUR = 3_600_000;

  /**
   * The real loop tick (orchestrator and review candidate collection, failing
   * where the first GitHub call does), behind the runtime's real condition list
   * and scheduled-run gate.
   */
  function conditionsSetup(
    failure: Error,
    /** Replaces the stubbed login probe with the real one over this `gh`. */
    ghJson?: (args: string[], owner: string) => Promise<unknown>,
  ) {
    process.env.SHIPWRIGHT_TASK_STORE_URL = `http://localhost:${server.port}`;
    process.env.SHIPWRIGHT_TASK_STORE_TOKEN = "test-token";
    let t = 5_000_000;
    let githubCalls = 0;
    let broken = true;
    const clock = { now: () => new Date(t) };
    const conditions = createTestConditions(() => t);
    const skipReasons: string[] = [];
    const counts: unknown[][] = [];
    const gate = createScheduledRunGate({
      conditions,
      resolveRuntime: () => "claude",
      modelRunsStarted: () => 0,
      cronRunReporter: {
        createRun: async () => "run-1",
        skipRun: async (_cronId, _runId, _at, reason) => {
          skipReasons.push(reason);
        },
      },
      metrics: { count: (...a) => counts.push(a) },
      clock,
    });
    const reported: string[] = [];
    const record = (what: string) => () => {
      reported.push(what);
    };
    const fail = () => {
      if (broken) throw failure;
    };
    const orchestrator = createLoopOrchestrator({
      getDevTaskCandidates: async () => [],
      getReviewCandidates: () =>
        getReviewCandidates({
          getScopedRepos: () => ["acme/widgets"],
          getCurrentUser: async () => {
            githubCalls++;
            fail();
            return "bot";
          },
          listOpenPrs: async () => [],
          isSelfReviewAllowed: async () => false,
        } as unknown as Parameters<typeof getReviewCandidates>[0]),
      getPatchCandidates: async () => [],
      workQueueReporter: { reportSnapshot: async () => {} },
      loopCronId: "loop-cron",
      clock,
    } as unknown as Parameters<typeof createLoopOrchestrator>[0]);
    const ext = createCodingExtension(
      {
        config: { shipwright: { agentId: "agent-a" } },
        cronRunReporter: {
          createRun: record("createRun"),
          skipRun: record("skipRun"),
        },
        sentryClient: {
          captureException: record("captureException"),
          metrics: { count: record("metric") },
        },
        conditions,
      } as unknown as AgentExtensionContext,
      {
        createOrchestrator: (async () => orchestrator) as never,
        tickOffset: { offsetMs: 0 },
        ghJson: ghJson as never,
        ghGuard: {
          now: () => t,
          random: () => 0,
          warn: record("warn"),
          getRateLimitReset: async () => t + 120_000,
          ...(!ghJson && {
            probeLogin: async () => {
              fail();
              return true;
            },
          }),
        },
      },
    );
    ext.onCronJobs?.([
      {
        id: "review",
        name: "shipwright-review",
        enabled: true,
        parentCronId: "loop-cron",
      } as never,
    ]);
    return {
      ext,
      conditions,
      reported,
      skipReasons,
      counts,
      githubCalls: () => githubCalls,
      /** A scheduled loop run, through the runtime's gate. */
      loopRun: () =>
        gate({ jobId: "loop-cron", dispatch: "loop" }, async () => {
          await ext.dispatchLoop?.("loop-cron");
        }),
      /** Whether a scheduled run other than the loop would start. */
      async otherRunStarts() {
        let ran = false;
        await gate({ jobId: "other-cron", dispatch: "generic" }, async () => {
          ran = true;
        });
        return ran;
      },
      fix: () => {
        broken = false;
      },
      advance: (ms: number) => (t += ms),
    };
  }

  const syncConfig = async (h: ReturnType<typeof conditionsSetup>) => {
    h.ext.onConfigSync?.({ repos: [] } as never);
    await Bun.sleep(0);
  };

  const loopOnly = (type: string) => [
    expect.objectContaining({ type, pauses: "loop" }),
  ];

  const pausedOnce = (type: string) => ({
    skipReasons: [`condition:paused:${type}`],
    counts: [["agent_condition_paused", 1, { attributes: { type } }]],
    reported: [],
  });

  const outage = (h: ReturnType<typeof conditionsSetup>) => ({
    skipReasons: h.skipReasons,
    counts: h.counts,
    reported: h.reported,
  });

  test("a rejected login pauses only the loop until the login changes", async () => {
    const h = conditionsSetup(new GhAuthError("Bad credentials"));
    await h.loopRun();
    await h.loopRun();
    await h.loopRun();
    expect(h.conditions.list()).toEqual(loopOnly("gh-login-rejected"));
    expect(h.githubCalls()).toBe(1);
    expect(await h.otherRunStarts()).toBe(true);
    // The hourly try, still rejected: the same outage.
    h.advance(HOUR);
    await h.loopRun();
    await h.loopRun();
    expect(h.githubCalls()).toBe(2);
    await syncConfig(h);
    expect(h.conditions.list()).toHaveLength(1);
    h.fix();
    await syncConfig(h);
    expect(h.conditions.list()).toEqual([]);
    await h.loopRun();
    expect(h.githubCalls()).toBe(3);
    expect(outage(h)).toEqual(pausedOnce("gh-login-rejected"));
  });

  test("a config sync probes each scoped org once and ends a rejected login", async () => {
    const savedRepos = agentReposRef.get();
    agentReposRef.set(["acme/widgets", "acme/gadgets", "globex/app"]);
    try {
      let rejecting = true;
      let probed: unknown[][] = [];
      const h = conditionsSetup(
        new GhAuthError("Bad credentials"),
        async (args, owner) => {
          probed.push([args, owner]);
          if (rejecting) throw new GhAuthError("Bad credentials");
          return {};
        },
      );
      await h.loopRun();
      expect(h.conditions.list()).toEqual(loopOnly("gh-login-rejected"));
      rejecting = false;
      probed = [];
      await syncConfig(h);
      expect(probed).toEqual([
        [["api", "rate_limit"], "acme"],
        [["api", "rate_limit"], "globex"],
      ]);
      expect(h.conditions.list()).toEqual([]);
    } finally {
      agentReposRef.set(savedRepos);
    }
  });

  test("a missing login pauses the loop after 10 minutes, until one is available", async () => {
    const h = conditionsSetup(new GhNoTokenError("no token"));
    await h.loopRun();
    await h.loopRun();
    expect(h.conditions.list()).toEqual([]);
    expect(h.githubCalls()).toBe(2);
    expect(h.skipReasons).toEqual([]);
    h.advance(10 * 60_000);
    await h.loopRun();
    await h.loopRun();
    await h.loopRun();
    expect(h.conditions.list()).toEqual(loopOnly("gh-no-login"));
    expect(h.githubCalls()).toBe(3);
    expect(await h.otherRunStarts()).toBe(true);
    h.fix();
    await syncConfig(h);
    await h.loopRun();
    expect(h.githubCalls()).toBe(4);
    expect(h.conditions.started).toEqual(["gh-no-login"]);
    expect(outage(h)).toEqual(pausedOnce("gh-no-login"));
  });

  test("a rate limit pauses the loop until the reset", async () => {
    const h = conditionsSetup(
      new Error("GraphQL: API rate limit already exceeded for user"),
    );
    await h.loopRun();
    expect(h.conditions.list()).toEqual(loopOnly("gh-rate-limited"));
    expect(h.conditions.list()[0]?.endsAt?.getTime()).toBe(5_120_000);
    h.advance(119_999);
    await h.loopRun();
    await h.loopRun();
    await syncConfig(h);
    expect(h.githubCalls()).toBe(1);
    expect(await h.otherRunStarts()).toBe(true);
    h.fix();
    h.advance(1);
    await h.loopRun();
    expect(h.githubCalls()).toBe(2);
    expect(h.conditions.list()).toEqual([]);
    expect(outage(h)).toEqual(pausedOnce("gh-rate-limited"));
  });
});
