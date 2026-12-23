import { describe, expect, test } from "bun:test";
import { GhAuthError } from "@app-vitals/agent-runtime/gh-helpers";
import {
  createGraphqlResetLookup,
  GH_AUTH_WARN_INTERVAL_MS,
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

describe("withGhAuthGuard", () => {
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

describe("withGhAuthGuard rate-limit backoff", () => {
  const RL = "GraphQL: API rate limit already exceeded for user ID 1.";

  function rlSetup(opts: {
    reset?: () => Promise<number | undefined>;
    random?: number;
    tick?: () => Promise<void>;
  }) {
    const warns: string[] = [];
    const counts: Array<{ name: string; value: number; options: unknown }> = [];
    const created: unknown[][] = [];
    const skipped: unknown[][] = [];
    let t = 1_000_000;
    let ticks = 0;
    const tick =
      opts.tick ??
      (async () => {
        throw new Error(RL);
      });
    const run = withGhAuthGuard(
      async () => {
        ticks++;
        await tick();
      },
      {
        agentName: "doc",
        agentId: "agent-1",
        now: () => t,
        random: () => opts.random ?? 0,
        warn: (m) => warns.push(m),
        getRateLimitReset: opts.reset ?? (async () => undefined),
        getOwner: () => "acme",
        cronRunReporter: {
          createRun: async (...a: unknown[]) => {
            created.push(a);
            return "run-1";
          },
          skipRun: async (...a: unknown[]) => {
            skipped.push(a);
          },
        },
        sentryClient: {
          captureException: () => {},
          metrics: {
            count: (name: string, value: number, options?: unknown) =>
              counts.push({ name, value, options }),
          },
        },
      },
    );
    return {
      run,
      warns,
      counts,
      created,
      skipped,
      ticks: () => ticks,
      advance: (ms: number) => (t += ms),
      time: () => t,
    };
  }

  test("skips ticks until the GraphQL reset, then resumes", async () => {
    const s = rlSetup({ reset: async () => 1_000_000 + 120_000 });
    await s.run("loop");
    expect(s.ticks()).toBe(1);
    s.advance(119_999);
    await s.run("loop");
    await s.run("loop");
    expect(s.ticks()).toBe(1);
    s.advance(1);
    await s.run("loop");
    expect(s.ticks()).toBe(2);
  });

  test("falls back to 10 min when the reset lookup returns undefined or throws", async () => {
    for (const reset of [
      async () => undefined,
      async () => {
        throw new Error("gh down");
      },
    ]) {
      const s = rlSetup({ reset });
      await s.run("loop");
      s.advance(RATE_LIMIT_FALLBACK_MS - 1);
      await s.run("loop");
      expect(s.ticks()).toBe(1);
      s.advance(1);
      await s.run("loop");
      expect(s.ticks()).toBe(2);
    }
  });

  test("caps the backoff at 60 min", async () => {
    const s = rlSetup({ reset: async () => 1_000_000 + 5 * 3_600_000 });
    await s.run("loop");
    s.advance(RATE_LIMIT_MAX_BACKOFF_MS - 1);
    await s.run("loop");
    expect(s.ticks()).toBe(1);
    s.advance(1);
    await s.run("loop");
    expect(s.ticks()).toBe(2);
  });

  test("a past reset still waits for jitter only", async () => {
    const s = rlSetup({ reset: async () => 1, random: 0.5 });
    await s.run("loop");
    s.advance(RATE_LIMIT_JITTER_MAX_MS / 2 - 1);
    await s.run("loop");
    expect(s.ticks()).toBe(1);
    s.advance(1);
    await s.run("loop");
    expect(s.ticks()).toBe(2);
  });

  test("jitter is 0..60s added after the cap", async () => {
    const lo = rlSetup({ random: 0 });
    await lo.run("loop");
    lo.advance(RATE_LIMIT_FALLBACK_MS);
    await lo.run("loop");
    expect(lo.ticks()).toBe(2);

    const hi = rlSetup({ random: 0.999999 });
    await hi.run("loop");
    hi.advance(RATE_LIMIT_FALLBACK_MS + RATE_LIMIT_JITTER_MAX_MS - 2);
    await hi.run("loop");
    expect(hi.ticks()).toBe(1);
    hi.advance(1);
    await hi.run("loop");
    expect(hi.ticks()).toBe(2);
  });

  test("reports once per episode, not per skipped tick; no throw", async () => {
    const s = rlSetup({});
    await s.run("loop");
    await s.run("loop");
    await s.run("loop");
    expect(s.warns).toHaveLength(1);
    expect(s.warns[0]).toContain("rate");
    expect(s.counts).toEqual([
      {
        name: "gh_rate_limited",
        value: 1,
        options: { attributes: { agent_id: "agent-1", owner: "acme" } },
      },
    ]);
    expect(s.created).toHaveLength(1);
    expect(s.created[0]?.[0]).toBe("loop");
    expect(s.skipped).toHaveLength(1);
    expect(s.skipped[0]?.[0]).toBe("loop");
    expect(s.skipped[0]?.[1]).toBe("run-1");
    const reason = s.skipped[0]?.[3] as string;
    expect(reason).toStartWith("gh:rate-limited until ");
    const iso = reason.slice("gh:rate-limited until ".length);
    expect(new Date(iso).getTime()).toBe(1_000_000 + RATE_LIMIT_FALLBACK_MS);
  });

  test("a new episode after resume reports again", async () => {
    const s = rlSetup({});
    await s.run("loop");
    s.advance(RATE_LIMIT_FALLBACK_MS);
    await s.run("loop");
    expect(s.ticks()).toBe(2);
    expect(s.warns).toHaveLength(2);
    expect(s.counts).toHaveLength(2);
    expect(s.skipped).toHaveLength(2);
  });

  test("matches 'API rate limit exceeded' too, case-insensitively", async () => {
    const s = rlSetup({
      tick: async () => {
        throw new Error("HTTP 403: API Rate Limit Exceeded for x");
      },
    });
    await s.run("loop");
    expect(s.counts).toHaveLength(1);
  });

  test("other errors still propagate and do not back off", async () => {
    const boom = new Error("TLS handshake timeout");
    const s = rlSetup({
      tick: async () => {
        throw boom;
      },
    });
    await expect(s.run("loop")).rejects.toBe(boom);
    await expect(s.run("loop")).rejects.toBe(boom);
    expect(s.ticks()).toBe(2);
    expect(s.counts).toHaveLength(0);
    expect(s.skipped).toHaveLength(0);
  });

  test("a failing reporter or sentry never throws out of the guard", async () => {
    const warns: string[] = [];
    const run = withGhAuthGuard(
      async () => {
        throw new Error(RL);
      },
      {
        agentName: "doc",
        warn: (m) => warns.push(m),
        cronRunReporter: {
          createRun: async () => {
            throw new Error("admin down");
          },
          skipRun: async () => {},
        },
        sentryClient: {
          captureException: () => {},
          metrics: {
            count: () => {
              throw new Error("sentry");
            },
          },
        },
      },
    );
    await run("loop");
    expect(warns.length).toBeGreaterThanOrEqual(1);
  });

  test("GhAuthError handling is unchanged", async () => {
    const s = rlSetup({
      tick: async () => {
        throw new GhAuthError("Bad credentials");
      },
    });
    await s.run("loop");
    await s.run("loop");
    expect(s.ticks()).toBe(2);
    expect(s.warns).toHaveLength(1);
    expect(s.warns[0]).toStartWith("[gh-auth]");
    expect(s.counts).toHaveLength(0);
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
