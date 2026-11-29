/**
 * plugins/shipwright/scripts/check-learn-dream.unit.test.ts
 *
 * Unit tests for check-learn-dream.ts
 *
 * Design: the script exports a `run(deps)` function that accepts injected
 * dependencies. Tests inject stub implementations — no file I/O is executed.
 */

import { describe, expect, test } from "bun:test";
import {
  fetchLastRunAnchor,
  run,
  sanitizeWorkspacePathForClaudeProjects,
} from "./check-learn-dream.ts";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeDeps(overrides: {
  readLastRunAnchor?: () => string | null | Promise<string | null>;
  listTranscriptMtimes?: () => number[] | null;
}) {
  return {
    readLastRunAnchor: async () =>
      (overrides.readLastRunAnchor ?? (() => "2026-07-01T00:00:00.000Z"))(),
    listTranscriptMtimes: overrides.listTranscriptMtimes ?? (() => []),
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("check-learn-dream", () => {
  test("exits 0 (first run) when no last-run anchor is found", async () => {
    const deps = makeDeps({ readLastRunAnchor: () => null });
    const result = await run(deps);
    expect(result.exit).toBe(0);
  });

  test("exits 1 when anchor is newer than all transcripts", async () => {
    const anchor = new Date("2026-07-05T00:00:00.000Z").toISOString();
    const olderMtimes = [
      new Date("2026-07-01T00:00:00.000Z").getTime(),
      new Date("2026-07-03T00:00:00.000Z").getTime(),
    ];
    const deps = makeDeps({
      readLastRunAnchor: () => anchor,
      listTranscriptMtimes: () => olderMtimes,
    });
    const result = await run(deps);
    expect(result.exit).toBe(1);
    expect(result.output).toBe("");
  });

  test("exits 1 when there are no transcript files at all", async () => {
    const anchor = new Date("2026-07-05T00:00:00.000Z").toISOString();
    const deps = makeDeps({
      readLastRunAnchor: () => anchor,
      listTranscriptMtimes: () => [],
    });
    const result = await run(deps);
    expect(result.exit).toBe(1);
    expect(result.output).toBe("");
  });

  test("exits 0 when anchor is older than at least one transcript", async () => {
    const anchor = new Date("2026-07-01T00:00:00.000Z").toISOString();
    const mtimes = [
      new Date("2026-06-30T00:00:00.000Z").getTime(),
      new Date("2026-07-05T00:00:00.000Z").getTime(),
    ];
    const deps = makeDeps({
      readLastRunAnchor: () => anchor,
      listTranscriptMtimes: () => mtimes,
    });
    const result = await run(deps);
    expect(result.exit).toBe(0);
    expect(result.output.length).toBeGreaterThan(0);
  });

  test("exits 0 with a summary mentioning the count of newer transcripts", async () => {
    const anchor = new Date("2026-07-01T00:00:00.000Z").toISOString();
    const mtimes = [
      new Date("2026-07-02T00:00:00.000Z").getTime(),
      new Date("2026-07-03T00:00:00.000Z").getTime(),
      new Date("2026-06-01T00:00:00.000Z").getTime(),
    ];
    const deps = makeDeps({
      readLastRunAnchor: () => anchor,
      listTranscriptMtimes: () => mtimes,
    });
    const result = await run(deps);
    expect(result.exit).toBe(0);
    expect(result.output).toContain("2");
  });

  test("exits 0 with non-empty output when listTranscriptMtimes returns null (read failure — permissive)", async () => {
    const deps = makeDeps({
      readLastRunAnchor: () => "2026-07-01T00:00:00.000Z",
      listTranscriptMtimes: () => null,
    });
    const result = await run(deps);
    expect(result.exit).toBe(0);
    expect(result.output.length).toBeGreaterThan(0);
  });

  test("exits 0 with non-empty output when the anchor is unparsable (permissive)", async () => {
    const deps = makeDeps({
      readLastRunAnchor: () => "not-a-valid-date",
      listTranscriptMtimes: () => [],
    });
    const result = await run(deps);
    expect(result.exit).toBe(0);
    expect(result.output.length).toBeGreaterThan(0);
  });
});

describe("sanitizeWorkspacePathForClaudeProjects", () => {
  test("replaces slashes with dashes", () => {
    expect(
      sanitizeWorkspacePathForClaudeProjects("/data/agent-home/workspace"),
    ).toBe("-data-agent-home-workspace");
  });

  test("replaces dots with dashes so dotted workspace paths resolve correctly", () => {
    expect(
      sanitizeWorkspacePathForClaudeProjects("/home/user/my.workspace"),
    ).toBe("-home-user-my-workspace");
  });

  test("replaces both slashes and dots in the same path", () => {
    expect(
      sanitizeWorkspacePathForClaudeProjects("/Users/me/proj.ects/app.v2"),
    ).toBe("-Users-me-proj-ects-app-v2");
  });
});

// ─── fetchLastRunAnchor (agent cron log) ──────────────────────────────────────

const ENV = {
  SHIPWRIGHT_API_URL: "https://api.example.com/",
  SHIPWRIGHT_AGENT_ID: "agent-1",
  SHIPWRIGHT_AGENT_API_KEY: "key",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function stubFetch(
  crons: Response | (() => Response),
  runs?: Response | (() => Response),
) {
  const calls: string[] = [];
  const fn = (async (url: string, init?: RequestInit) => {
    calls.push(url);
    expect(
      (init?.headers as Record<string, string> | undefined)?.Authorization,
    ).toBe("Bearer key");
    const pick = url.includes("/runs") ? runs : crons;
    if (!pick) throw new Error("unexpected call");
    return typeof pick === "function" ? pick() : pick.clone();
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const CRONS = [
  { id: "c-other", name: "shipwright-loop" },
  { id: "c-dream", name: "learn-dream" },
];

describe("fetchLastRunAnchor", () => {
  test("falls back to startedAt of the newest completed run when completedAt is absent", async () => {
    const { fn, calls } = stubFetch(
      json(CRONS),
      json({
        items: [
          {
            startedAt: "2026-07-05T00:00:00.000Z",
            outcome: "error",
            skipped: false,
          },
          {
            startedAt: "2026-07-04T00:00:00.000Z",
            outcome: "completed",
            skipped: true,
          },
          {
            startedAt: "2026-07-03T00:00:00.000Z",
            outcome: "completed",
            skipped: false,
          },
          {
            startedAt: "2026-07-02T00:00:00.000Z",
            outcome: "completed",
            skipped: false,
          },
        ],
      }),
    );
    expect(await fetchLastRunAnchor({ fetchFn: fn, env: ENV })).toBe(
      "2026-07-03T00:00:00.000Z",
    );
    expect(calls[0]).toBe("https://api.example.com/agents/agent-1/crons");
    expect(calls[1]).toContain("/agents/agent-1/crons/c-dream/runs?limit=");
  });

  test("anchors on completedAt (run end), not startedAt", async () => {
    const { fn } = stubFetch(
      json(CRONS),
      json({
        items: [
          {
            startedAt: "2026-07-03T00:00:00.000Z",
            completedAt: "2026-07-03T00:20:00.000Z",
            outcome: "completed",
            skipped: false,
          },
          {
            startedAt: "2026-07-02T00:00:00.000Z",
            completedAt: "2026-07-02T00:20:00.000Z",
            outcome: "completed",
            skipped: false,
          },
        ],
      }),
    );
    expect(await fetchLastRunAnchor({ fetchFn: fn, env: ENV })).toBe(
      "2026-07-03T00:20:00.000Z",
    );
  });

  test("the run's own transcript (written during the run) does not trigger another run", async () => {
    const { fn } = stubFetch(
      json(CRONS),
      json({
        items: [
          {
            startedAt: "2026-07-03T00:00:00.000Z",
            completedAt: "2026-07-03T00:20:00.000Z",
            outcome: "completed",
          },
        ],
      }),
    );
    const anchor = await fetchLastRunAnchor({ fetchFn: fn, env: ENV });
    // Own transcript last written mid-run: after startedAt, before completedAt.
    const result = await run({
      readLastRunAnchor: async () => anchor,
      listTranscriptMtimes: () => [Date.parse("2026-07-03T00:19:00.000Z")],
    });
    expect(result.exit).toBe(1);
  });

  test("falls back to startedAt when completedAt is null or unparsable", async () => {
    const { fn } = stubFetch(
      json(CRONS),
      json({
        items: [
          {
            startedAt: "2026-07-03T00:00:00.000Z",
            completedAt: null,
            outcome: "completed",
          },
          {
            startedAt: "2026-07-02T00:00:00.000Z",
            completedAt: "garbage",
            outcome: "completed",
          },
        ],
      }),
    );
    expect(await fetchLastRunAnchor({ fetchFn: fn, env: ENV })).toBe(
      "2026-07-03T00:00:00.000Z",
    );
  });

  test("accepts a { crons: [...] } wrapped listing", async () => {
    const { fn } = stubFetch(
      json({ crons: CRONS }),
      json({
        items: [
          { startedAt: "2026-07-03T00:00:00.000Z", outcome: "completed" },
        ],
      }),
    );
    expect(await fetchLastRunAnchor({ fetchFn: fn, env: ENV })).toBe(
      "2026-07-03T00:00:00.000Z",
    );
  });

  test("returns null when the learn-dream cron is missing", async () => {
    const { fn } = stubFetch(json([{ id: "x", name: "other" }]));
    expect(await fetchLastRunAnchor({ fetchFn: fn, env: ENV })).toBeNull();
  });

  test("returns null when there are no successful runs", async () => {
    const { fn } = stubFetch(
      json(CRONS),
      json({
        items: [{ startedAt: "2026-07-03T00:00:00.000Z", outcome: "error" }],
      }),
    );
    expect(await fetchLastRunAnchor({ fetchFn: fn, env: ENV })).toBeNull();
    const empty = stubFetch(json(CRONS), json({ items: [] }));
    expect(
      await fetchLastRunAnchor({ fetchFn: empty.fn, env: ENV }),
    ).toBeNull();
  });

  test("returns null on non-2xx, thrown fetch, or missing env", async () => {
    expect(
      await fetchLastRunAnchor({
        fetchFn: stubFetch(json({}, 500)).fn,
        env: ENV,
      }),
    ).toBeNull();
    expect(
      await fetchLastRunAnchor({
        fetchFn: stubFetch(json(CRONS), json({}, 503)).fn,
        env: ENV,
      }),
    ).toBeNull();
    const boom = (async () => {
      throw new Error("network");
    }) as unknown as typeof fetch;
    expect(await fetchLastRunAnchor({ fetchFn: boom, env: ENV })).toBeNull();
    expect(
      await fetchLastRunAnchor({
        fetchFn: boom,
        env: { ...ENV, SHIPWRIGHT_AGENT_API_KEY: "" },
      }),
    ).toBeNull();
  });

  test("an unparsable startedAt flows through run() permissively", async () => {
    const { fn } = stubFetch(
      json(CRONS),
      json({ items: [{ startedAt: "garbage", outcome: "completed" }] }),
    );
    const anchor = await fetchLastRunAnchor({ fetchFn: fn, env: ENV });
    const result = await run({
      readLastRunAnchor: async () => anchor,
      listTranscriptMtimes: () => [],
    });
    expect(result.exit).toBe(0);
  });
});
