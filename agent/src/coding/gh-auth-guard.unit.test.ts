import { describe, expect, test } from "bun:test";
import {
  GhAuthError,
  GhNoTokenError,
} from "@app-vitals/agent-runtime/gh-helpers";
import { createTestConditions } from "./__fixtures__/runtime-conditions.ts";
import {
  createGraphqlResetLookup,
  createLoginProbe,
  GH_AUTH_WARN_INTERVAL_MS,
  GH_LOGIN_REJECTED_CONDITION,
  GH_NO_LOGIN_AFTER_MS,
  GH_NO_LOGIN_CONDITION,
  GH_RATE_LIMITED_CONDITION,
  type GhAuthGuardDeps,
  RATE_LIMIT_FALLBACK_MS,
  RATE_LIMIT_JITTER_MAX_MS,
  RATE_LIMIT_MAX_BACKOFF_MS,
  withGhAuthGuard,
} from "./gh-auth-guard.ts";

function setup(tick: () => Promise<void>) {
  const warns: string[] = [];
  let t = 1_000;
  const run = withGhAuthGuard(tick, {
    agentName: "doc",
    now: () => t,
    warn: (m) => warns.push(m),
  });
  return { run, warns, advance: (ms: number) => (t += ms) };
}

describe("withGhAuthGuard without conditions (older runtime)", () => {
  test("GhAuthError warns once with [gh-auth] prefix and does not throw", async () => {
    const { run, warns } = setup(async () => {
      throw new GhAuthError("Bad credentials");
    });
    await run();
    expect(warns).toHaveLength(1);
    expect(warns[0]).toStartWith("[gh-auth]");
    expect(warns[0]).toContain("doc");
  });

  test("rate-limits within the window and logs again after it", async () => {
    const { run, warns, advance } = setup(async () => {
      throw new GhAuthError("HTTP 401");
    });
    await run();
    advance(GH_AUTH_WARN_INTERVAL_MS - 1);
    await run();
    expect(warns).toHaveLength(1);
    advance(1);
    await run();
    expect(warns).toHaveLength(2);
  });

  test("non-GhAuthError propagates unchanged", async () => {
    const boom = new Error("TLS handshake timeout");
    const { run, warns } = setup(async () => {
      throw boom;
    });
    await expect(run()).rejects.toBe(boom);
    expect(warns).toHaveLength(0);
  });

  test("GhNoTokenError propagates unchanged", async () => {
    const boom = new GhNoTokenError("no token");
    const { run } = setup(async () => {
      throw boom;
    });
    await expect(run()).rejects.toBe(boom);
  });

  test("a rate limit warns once, records one skipped run and skips ticks until the reset", async () => {
    let t = 1_000_000;
    let ticks = 0;
    const warns: string[] = [];
    const counts: string[] = [];
    const skipped: unknown[][] = [];
    const run = withGhAuthGuard(
      async () => {
        ticks++;
        throw new Error("API rate limit exceeded");
      },
      {
        agentName: "doc",
        now: () => t,
        random: () => 0,
        warn: (m) => warns.push(m),
        cronRunReporter: {
          createRun: async () => "run-1",
          skipRun: async (...a: unknown[]) => {
            skipped.push(a);
          },
        },
        sentryClient: { metrics: { count: (name) => counts.push(name) } },
      },
    );
    await run("loop");
    await run("loop");
    expect(ticks).toBe(1);
    expect(warns).toHaveLength(1);
    expect(counts).toEqual(["gh_rate_limited"]);
    expect(skipped[0]?.[3]).toBe(
      `gh:rate-limited until ${new Date(t + RATE_LIMIT_FALLBACK_MS).toISOString()}`,
    );
    t += RATE_LIMIT_FALLBACK_MS;
    await run("loop");
    expect(ticks).toBe(2);
  });

  test("a failing reporter or metrics client never throws, and the wait still holds", async () => {
    let ticks = 0;
    const run = withGhAuthGuard(
      async () => {
        ticks++;
        throw new Error("API rate limit exceeded");
      },
      {
        agentName: "doc",
        now: () => 1_000_000,
        warn: () => {},
        cronRunReporter: {
          createRun: async () => {
            throw new Error("admin down");
          },
          skipRun: async () => {},
        },
        sentryClient: {
          metrics: {
            count: () => {
              throw new Error("sentry");
            },
          },
        },
      },
    );
    await expect(run("loop")).resolves.toBeUndefined();
    await run("loop");
    expect(ticks).toBe(1);
  });

  test("successful tick passes through", async () => {
    let ran = false;
    const { run, warns } = setup(async () => {
      ran = true;
    });
    await run();
    expect(ran).toBe(true);
    expect(warns).toHaveLength(0);
  });
});

const RL = "GraphQL: API rate limit already exceeded for user ID 1.";
const T0 = 1_000_000;

/**
 * The guard over the runtime's condition list, with one shared injected clock.
 * `attempt()` is a scheduled loop run: it only reaches the guard when the
 * runtime admits it, including the hourly try.
 */
function condSetup(
  opts: Partial<GhAuthGuardDeps> & {
    tick?: () => Promise<"skipped" | undefined>;
  } = {},
) {
  let t = T0;
  let ticks = 0;
  let tickError: Error | undefined;
  let tickResult: "skipped" | undefined;
  let loginError: Error | undefined;
  let probes = 0;
  const warns: string[] = [];
  const counts: string[] = [];
  const created: unknown[][] = [];
  const conditions = createTestConditions(() => t);
  const { tick, ...deps } = opts;
  const run = withGhAuthGuard(
    async () => {
      ticks++;
      if (tick) return tick();
      if (tickError) throw tickError;
      return tickResult;
    },
    {
      agentName: "doc",
      now: () => t,
      random: () => 0,
      warn: (m) => warns.push(m),
      conditions,
      probeLogin: async () => {
        probes++;
        if (loginError) throw loginError;
        return true;
      },
      cronRunReporter: {
        createRun: async (...a: unknown[]) => {
          created.push(a);
          return "run-1";
        },
        skipRun: async () => {},
      },
      sentryClient: { metrics: { count: (name) => counts.push(name) } },
      ...deps,
    },
  );
  return {
    run,
    conditions,
    warns,
    counts,
    created,
    ticks: () => ticks,
    probes: () => probes,
    /** A scheduled loop run, admitted or paused by the condition list. */
    async attempt() {
      const { admitted } = conditions.admit({
        dispatch: "loop",
        runtime: "claude",
      });
      if (admitted) await run("loop");
      return admitted;
    },
    types: () => conditions.list().map((c) => c.type),
    failWith: (err: Error | undefined) => {
      tickError = err;
    },
    skipTicks: () => {
      tickError = undefined;
      tickResult = "skipped";
    },
    login: (err: Error | undefined) => {
      loginError = err;
    },
    advance: (ms: number) => (t += ms),
    time: () => t,
  };
}

const HOUR = 3_600_000;
const rejected = () => new GhAuthError("Bad credentials");
const noToken = () => new GhNoTokenError("no GitHub App token is held");

describe("withGhAuthGuard login rejected", () => {
  test("starts a loop-only condition with no end time and reports nothing itself", async () => {
    const s = condSetup();
    s.failWith(rejected());
    s.login(rejected());
    await s.run("loop");
    expect(s.conditions.list()).toEqual([
      expect.objectContaining({
        type: GH_LOGIN_REJECTED_CONDITION,
        pauses: "loop",
      }),
    ]);
    expect(s.conditions.list()[0]?.endsAt).toBeUndefined();
    expect(s.conditions.list()[0]?.reason).not.toContain("Bad credentials");
    expect(s.warns).toEqual([]);
    expect(s.counts).toEqual([]);
    expect(s.created).toEqual([]);
  });

  test("ends when the login changes, seen by the probe", async () => {
    const s = condSetup();
    s.failWith(rejected());
    s.login(rejected());
    await s.run("loop");
    await s.run.checkLogin();
    expect(s.types()).toEqual([GH_LOGIN_REJECTED_CONDITION]);
    s.login(undefined);
    await s.run.checkLogin();
    expect(s.types()).toEqual([]);
  });

  test("a brief 401 the probe never saw does not pause the loop", async () => {
    const s = condSetup();
    s.failWith(rejected());
    await s.run("loop");
    s.failWith(undefined);
    expect(await s.attempt()).toBe(true);
    expect(s.ticks()).toBe(2);
    expect(s.types()).toEqual([]);
  });

  test("a rejection the probe never sees gets one early retry per outage", async () => {
    const s = condSetup();
    s.failWith(rejected());
    await s.run("loop");
    expect(await s.attempt()).toBe(true);
    for (let i = 0; i < 3; i++) {
      await s.run.checkLogin();
      expect(await s.attempt()).toBe(false);
    }
    expect(s.types()).toEqual([GH_LOGIN_REJECTED_CONDITION]);
    // The hourly try, still rejected, does not grant another one.
    s.advance(HOUR);
    expect(await s.attempt()).toBe(true);
    await s.run.checkLogin();
    expect(await s.attempt()).toBe(false);
    // A tick that works ends the outage; the next one gets its own retry.
    s.advance(HOUR);
    s.failWith(undefined);
    expect(await s.attempt()).toBe(true);
    s.failWith(rejected());
    expect(await s.attempt()).toBe(true);
    expect(await s.attempt()).toBe(true);
    expect(await s.attempt()).toBe(false);
  });

  test("the probe made at the rejection is enough for one later probe to end it", async () => {
    const s = condSetup();
    // Use up the early retry, so only a rejection the probe saw can end it.
    s.failWith(rejected());
    await s.run("loop");
    await s.run.checkLogin();
    s.login(rejected());
    await s.run("loop");
    expect(s.types()).toEqual([GH_LOGIN_REJECTED_CONDITION]);
    s.login(undefined);
    await s.run.checkLogin();
    expect(s.types()).toEqual([]);
  });

  test("ends when an hourly try works, and stays through one that fails", async () => {
    const s = condSetup();
    s.failWith(rejected());
    s.login(rejected());
    await s.run("loop");
    s.advance(HOUR - 1);
    expect(await s.attempt()).toBe(false);
    s.advance(1);
    expect(await s.attempt()).toBe(true);
    expect(s.types()).toEqual([GH_LOGIN_REJECTED_CONDITION]);
    expect(await s.attempt()).toBe(false);
    s.advance(HOUR);
    s.failWith(undefined);
    expect(await s.attempt()).toBe(true);
    expect(s.types()).toEqual([]);
    expect(s.conditions.started).toEqual([GH_LOGIN_REJECTED_CONDITION]);
  });

  test("a tick that never reached GitHub ends nothing", async () => {
    const s = condSetup();
    s.failWith(rejected());
    s.login(rejected());
    await s.run("loop");
    s.skipTicks();
    await s.run("loop");
    expect(s.types()).toEqual([GH_LOGIN_REJECTED_CONDITION]);
  });
});

describe("withGhAuthGuard no login", () => {
  test("flags nothing and sends no error before 10 minutes, then starts one condition", async () => {
    const s = condSetup();
    s.failWith(noToken());
    s.login(noToken());
    await s.run("loop");
    s.advance(GH_NO_LOGIN_AFTER_MS - 1);
    await s.run("loop");
    await s.run.checkLogin();
    expect(s.types()).toEqual([]);
    expect(s.counts).toEqual([]);
    expect(s.created).toEqual([]);
    s.advance(1);
    await s.run("loop");
    await s.run("loop");
    expect(s.conditions.list()).toEqual([
      expect.objectContaining({ type: GH_NO_LOGIN_CONDITION, pauses: "loop" }),
    ]);
    expect(s.conditions.list()[0]?.endsAt).toBeUndefined();
    expect(GH_NO_LOGIN_AFTER_MS).toBe(10 * 60_000);
  });

  test("ends as soon as a login is available, and the loop resumes", async () => {
    const s = condSetup();
    s.failWith(noToken());
    await s.run("loop");
    s.advance(GH_NO_LOGIN_AFTER_MS);
    await s.run("loop");
    expect(await s.attempt()).toBe(false);
    s.failWith(undefined);
    await s.run.checkLogin();
    expect(s.types()).toEqual([]);
    expect(await s.attempt()).toBe(true);
  });

  test("a login seen within 10 minutes restarts the wait", async () => {
    const s = condSetup();
    s.failWith(noToken());
    await s.run("loop");
    s.advance(GH_NO_LOGIN_AFTER_MS - 1);
    await s.run.checkLogin();
    s.advance(1);
    await s.run("loop");
    expect(s.types()).toEqual([]);
  });

  test("a tick that never reached GitHub does not restart the wait", async () => {
    const s = condSetup();
    s.failWith(noToken());
    s.login(noToken());
    await s.run("loop");
    s.skipTicks();
    await s.run("loop");
    s.advance(GH_NO_LOGIN_AFTER_MS);
    s.failWith(noToken());
    await s.run("loop");
    expect(s.types()).toEqual([GH_NO_LOGIN_CONDITION]);
  });

  test("an hourly try that works ends it without a probe", async () => {
    const s = condSetup({ probeLogin: undefined });
    s.failWith(noToken());
    await s.run("loop");
    s.advance(GH_NO_LOGIN_AFTER_MS);
    await s.run("loop");
    s.failWith(undefined);
    s.advance(HOUR);
    expect(await s.attempt()).toBe(true);
    expect(s.types()).toEqual([]);
  });

  test("a rejected login replaces the missing-login condition, and the other way round", async () => {
    const s = condSetup();
    s.failWith(noToken());
    await s.run("loop");
    s.advance(GH_NO_LOGIN_AFTER_MS);
    await s.run("loop");
    s.failWith(rejected());
    s.login(rejected());
    await s.run("loop");
    expect(s.types()).toEqual([GH_LOGIN_REJECTED_CONDITION]);
    s.failWith(noToken());
    s.login(noToken());
    await s.run("loop");
    expect(s.types()).toEqual([GH_LOGIN_REJECTED_CONDITION]);
    s.advance(GH_NO_LOGIN_AFTER_MS);
    await s.run("loop");
    expect(s.types()).toEqual([GH_NO_LOGIN_CONDITION]);
  });

  test("the probe is not called while nothing is wrong", async () => {
    const s = condSetup();
    await s.run("loop");
    await s.run.checkLogin();
    expect(s.probes()).toBe(0);
  });
});

describe("withGhAuthGuard rate-limit condition", () => {
  function rl(opts: Parameters<typeof condSetup>[0] = {}) {
    const s = condSetup(opts);
    s.failWith(new Error(RL));
    return s;
  }
  const endsAt = (s: ReturnType<typeof condSetup>) =>
    s.conditions.list()[0]?.endsAt?.getTime();

  test("pauses the loop until the GraphQL reset, then resumes", async () => {
    const s = rl({ getRateLimitReset: async () => T0 + 120_000 });
    await s.run("loop");
    expect(s.conditions.list()[0]).toEqual(
      expect.objectContaining({
        type: GH_RATE_LIMITED_CONDITION,
        pauses: "loop",
      }),
    );
    expect(endsAt(s)).toBe(T0 + 120_000);
    s.advance(119_999);
    expect(await s.attempt()).toBe(false);
    expect(s.ticks()).toBe(1);
    s.advance(1);
    s.failWith(undefined);
    expect(await s.attempt()).toBe(true);
    expect(s.ticks()).toBe(2);
    expect(s.warns).toEqual([]);
    expect(s.counts).toEqual([]);
    expect(s.created).toEqual([]);
  });

  test("falls back to 10 min when the reset lookup returns undefined or throws", async () => {
    for (const getRateLimitReset of [
      async () => undefined,
      async () => {
        throw new Error("gh down");
      },
    ]) {
      const s = rl({ getRateLimitReset });
      await s.run("loop");
      expect(endsAt(s)).toBe(T0 + RATE_LIMIT_FALLBACK_MS);
    }
  });

  test("caps the wait at 60 min", async () => {
    const s = rl({ getRateLimitReset: async () => T0 + 5 * HOUR });
    await s.run("loop");
    expect(endsAt(s)).toBe(T0 + RATE_LIMIT_MAX_BACKOFF_MS);
  });

  test("a past reset still waits for jitter only", async () => {
    const s = rl({ getRateLimitReset: async () => 1, random: () => 0.5 });
    await s.run("loop");
    expect(endsAt(s)).toBe(T0 + RATE_LIMIT_JITTER_MAX_MS / 2);
  });

  test("jitter is 0..60s added after the cap", async () => {
    const s = rl({
      getRateLimitReset: async () => T0 + 5 * HOUR,
      random: () => 0.999999,
    });
    await s.run("loop");
    expect(endsAt(s)).toBe(
      T0 + RATE_LIMIT_MAX_BACKOFF_MS + RATE_LIMIT_JITTER_MAX_MS - 1,
    );
  });

  test("a tick that bypasses the pause (Run now) does not call GitHub", async () => {
    const s = condSetup();
    s.failWith(new Error(RL));
    await s.run("loop");
    s.failWith(undefined);
    await s.run("loop");
    expect(s.ticks()).toBe(1);
    expect(s.types()).toEqual([GH_RATE_LIMITED_CONDITION]);
  });

  test("the probe makes no GitHub call during the wait", async () => {
    const s = condSetup();
    s.failWith(noToken());
    await s.run("loop");
    s.failWith(new Error(RL));
    await s.run("loop");
    await s.run.checkLogin();
    expect(s.probes()).toBe(0);
  });

  test("other errors propagate and start nothing", async () => {
    const boom = new Error("TLS handshake timeout");
    const s = condSetup();
    s.failWith(boom);
    await expect(s.run("loop")).rejects.toBe(boom);
    expect(s.types()).toEqual([]);
  });
});

describe("createLoginProbe", () => {
  test("asks the rate-limit-exempt endpoint once per owner", async () => {
    const calls: Array<{ args: string[]; owner: string }> = [];
    const probe = createLoginProbe({
      ghJson: (async (args: string[], owner: string) => {
        calls.push({ args, owner });
        return {};
      }) as never,
      getOwners: () => ["acme", "globex"],
    });
    expect(await probe()).toBe(true);
    expect(calls).toEqual([
      { args: ["api", "rate_limit"], owner: "acme" },
      { args: ["api", "rate_limit"], owner: "globex" },
    ]);
  });

  test("answers false without calling gh when no repo is scoped", async () => {
    const probe = createLoginProbe({
      ghJson: (async () => {
        throw new Error("must not be called");
      }) as never,
      getOwners: () => [],
    });
    expect(await probe()).toBe(false);
  });
});

describe("createGraphqlResetLookup", () => {
  const fixture = {
    resources: {
      core: { limit: 5000, remaining: 0, reset: 1700009999 },
      graphql: { limit: 5000, remaining: 0, reset: 1700000000 },
    },
  };

  test("returns graphql.reset in epoch ms, using the first scoped owner", async () => {
    const calls: Array<{ args: string[]; owner: string }> = [];
    const lookup = createGraphqlResetLookup({
      ghJson: (async (args: string[], owner: string) => {
        calls.push({ args, owner });
        return fixture;
      }) as never,
      getOwner: () => "acme",
    });
    expect(await lookup()).toBe(1700000000000);
    expect(calls).toEqual([{ args: ["api", "rate_limit"], owner: "acme" }]);
  });

  test("returns undefined without calling gh when no repo is scoped", async () => {
    let called = false;
    const lookup = createGraphqlResetLookup({
      ghJson: (async () => {
        called = true;
        return fixture;
      }) as never,
      getOwner: () => undefined,
    });
    expect(await lookup()).toBeUndefined();
    expect(called).toBe(false);
  });

  test("returns undefined when graphql.reset is missing", async () => {
    const lookup = createGraphqlResetLookup({
      ghJson: (async () => ({ resources: { core: { reset: 5 } } })) as never,
      getOwner: () => "acme",
    });
    expect(await lookup()).toBeUndefined();
  });
});
