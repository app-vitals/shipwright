/**
 * Unit tests: the hold, open and quiet rules of the error patrol, with an
 * injected clock and an in-memory provider.
 */
import { describe, expect, it } from "bun:test";
import type { ErrorIssue, ErrorProvider } from "./provider.ts";
import {
  isQuiet,
  isSingleBurst,
  MANY_USERS,
  type PriorFinding,
  parseSerious,
  type SeriousMap,
  scanRepo,
} from "./repo-filter.ts";

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const NOW = Date.parse("2026-06-20T12:00:00.000Z");
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

const issue = (over: Partial<ErrorIssue> = {}): ErrorIssue => ({
  id: "1",
  shortId: "API-1",
  title: "boom",
  culprit: "src/a.ts",
  permalink: "https://errors.example.test/1",
  count: 3,
  userCount: 1,
  firstSeen: ago(2 * HOUR),
  lastSeen: ago(HOUR),
  project: "api",
  ...over,
});

const scan = (
  issues: ErrorIssue[],
  prior: PriorFinding[] = [],
  extra: { serious?: SeriousMap; map?: Record<string, string | null> } = {},
) =>
  scanRepo(
    { listUnresolvedIssues: async () => issues } as unknown as ErrorProvider,
    {
      repo: "acme/api",
      projectRepoMap: extra.map ?? { api: "acme/api" },
      prior,
      serious: extra.serious,
      now: () => NOW,
    },
  );

const only = async (...args: Parameters<typeof scan>) => {
  const r = await scan(...args);
  const f = r.findings[0];
  if (!f) throw new Error("no finding");
  return { ...f, metrics: r.metrics, outcome: r.outcome };
};

describe("isSingleBurst", () => {
  it("is true under 24 hours and false at 24 hours", () => {
    const first = ago(3 * DAY);
    const plus = (ms: number) => new Date(Date.parse(first) + ms).toISOString();
    expect(isSingleBurst({ firstSeen: first, lastSeen: plus(DAY - 1) })).toBe(
      true,
    );
    expect(isSingleBurst({ firstSeen: first, lastSeen: plus(DAY) })).toBe(
      false,
    );
  });

  it("treats unreadable dates as not held", () => {
    expect(isSingleBurst({ firstSeen: "", lastSeen: ago(HOUR) })).toBe(false);
    expect(isSingleBurst({ firstSeen: ago(HOUR), lastSeen: "nope" })).toBe(
      false,
    );
  });
});

describe("isQuiet", () => {
  it("is true at 14 days without an event and false just under", () => {
    expect(isQuiet(ago(14 * DAY), NOW)).toBe(true);
    expect(isQuiet(ago(14 * DAY - 1), NOW)).toBe(false);
  });

  it("is false for an unreadable date", () => {
    expect(isQuiet("", NOW)).toBe(false);
    expect(isQuiet("nope", NOW)).toBe(false);
  });
});

describe("holding a single burst", () => {
  it("records a new burst as tracking and counts it as held, not new", async () => {
    const f = await only([issue()]);
    expect(f.status).toBe("tracking");
    expect(f.detail.heldReason).toBe("single_burst");
    expect(f.metrics).toMatchObject({ held: 1, new: 0 });
    expect(f.outcome).toBe("ok");
  });

  it("stays held without reporting a change", async () => {
    const f = await only([issue()], [{ fingerprint: "1", status: "tracking" }]);
    expect(f.status).toBe("tracking");
    expect(f.outcome).toBe("no_op");
  });

  it("opens a held error seen a day after it first appeared", async () => {
    const f = await only(
      [issue({ firstSeen: ago(26 * HOUR) })],
      [{ fingerprint: "1", status: "tracking", detail: { count: 3 } }],
    );
    expect(f.status).toBe("open");
    expect(f.detail.openedReason).toBe("seen_again");
    expect(f.metrics).toMatchObject({ new: 1, regressed: 0, held: 0 });
  });

  it("opens at once for many users, at the limit", async () => {
    const at = await only([issue({ userCount: MANY_USERS })]);
    expect(at.status).toBe("open");
    expect(at.detail.openedReason).toBe("many_users");
    expect((await only([issue({ userCount: MANY_USERS - 1 })])).status).toBe(
      "tracking",
    );
  });

  it("opens at once when judged serious, and records why", async () => {
    const f = await only([issue()], [], {
      serious: { "1": { kind: "payment", reason: "card charge failed" } },
    });
    expect(f.status).toBe("open");
    expect(f.detail.openedReason).toBe("serious: payment: card charge failed");
  });

  it("opens an error with unreadable dates", async () => {
    const f = await only([issue({ firstSeen: "" })]);
    expect(f.status).toBe("open");
    expect(f.detail.openedReason).toBe("unreadable_dates");
  });

  it("opens a returned error at once, however short the burst", async () => {
    const f = await only(
      [issue()],
      [
        {
          fingerprint: "1",
          status: "resolved",
          detail: { closedAs: "went_quiet" },
        },
      ],
    );
    expect(f.status).toBe("open");
    expect(f.detail.openedReason).toBe("returned");
    expect(f.detail.closedAs).toBeUndefined();
    expect(f.metrics.regressed).toBe(1);
  });

  it("keeps an open error open and keeps its reason", async () => {
    const f = await only(
      [issue()],
      [
        {
          fingerprint: "1",
          status: "open",
          detail: { count: 3, openedReason: "returned" },
        },
      ],
    );
    expect(f.status).toBe("open");
    expect(f.detail.openedReason).toBe("returned");
  });
});

describe("a quiet error is never queued for filing", () => {
  const quiet = issue({ firstSeen: ago(30 * DAY), lastSeen: ago(14 * DAY) });

  it("records a new quiet error as tracking, awaiting close", async () => {
    const f = await only([quiet]);
    expect(f.status).toBe("tracking");
    expect(f.detail.heldReason).toBe("quiet");
    expect(f.metrics).toMatchObject({ awaiting_close: 1, held: 0, new: 0 });
  });

  it("moves an open error with no task back to tracking", async () => {
    const f = await only([quiet], [{ fingerprint: "1", status: "open" }]);
    expect(f.status).toBe("tracking");
  });

  it("leaves an open error that has a task open", async () => {
    const f = await only(
      [quiet],
      [{ fingerprint: "1", status: "open", taskId: "error-1" }],
    );
    expect(f.status).toBe("open");
  });
});

describe("findings missing from the listing", () => {
  it("marks a held finding resolved only when the provider no longer lists it", async () => {
    const prior = [{ fingerprint: "1", status: "tracking" }];
    const gone = await only([], prior);
    expect(gone.status).toBe("resolved");

    const unmapped = await scan([issue()], prior, { map: { api: null } });
    expect(unmapped.findings).toEqual([]);
  });

  it("never re-emits a resolved finding", async () => {
    const r = await scan([], [{ fingerprint: "1", status: "resolved" }]);
    expect(r.findings).toEqual([]);
  });
});

describe("parseSerious", () => {
  it("accepts the three kinds with a reason", () => {
    const raw = {
      a: { kind: "data", reason: "rows dropped" },
      b: { kind: "security", reason: "token logged" },
      c: { kind: "payment", reason: "charge failed" },
    };
    expect(parseSerious(raw)).toEqual(raw as SeriousMap);
  });

  it("rejects another kind, a blank reason or a non-object", () => {
    expect(() => parseSerious({ a: { kind: "ui", reason: "x" } })).toThrow();
    expect(() => parseSerious({ a: { kind: "data", reason: " " } })).toThrow();
    expect(() => parseSerious([])).toThrow();
  });
});

describe("owner and outside holds", () => {
  const hold = (
    heldReason: string,
    over: Record<string, unknown> = {},
    id = "1",
  ): PriorFinding => ({
    fingerprint: id,
    status: "tracking",
    detail: { heldReason, culprit: "src/a.ts", errorKey: "k", ...over },
  });

  it("keeps an owner hold through a burst, many users' absence and serious judgments", async () => {
    const f = await only([issue()], [hold("owner")], {
      serious: { "1": { kind: "security", reason: "x" } },
    });
    expect(f.status).toBe("tracking");
    expect(f.detail.heldReason).toBe("owner");
    expect(f.metrics).toMatchObject({ held: 1, new: 0 });
  });

  it("releases an owner hold at MANY_USERS affected users", async () => {
    const f = await only([issue({ userCount: MANY_USERS })], [hold("owner")]);
    expect(f.status).toBe("open");
    expect(f.detail.openedReason).toBe("many_accounts");
    expect(f.metrics.new).toBe(1);
  });

  it("counts an account once and ignores resolved findings", async () => {
    const same = Array.from({ length: 12 }, (_, n) =>
      hold("owner", { account: "account-a" }, `p${n}`),
    );
    const resolved = Array.from({ length: 12 }, (_, n) => ({
      ...hold("owner", { account: `account-${n}` }, `r${n}`),
      status: "resolved",
    }));
    const f = await only(
      [issue()],
      [hold("owner", { account: "account-a" }), ...same, ...resolved],
    );
    expect(f.status).toBe("tracking");
  });

  it("counts one account once when its errors name different agents", async () => {
    const holds = Array.from({ length: 12 }, (_, n) =>
      hold("owner", { account: "account-a", agent: `agent-${n}` }, `${n + 1}`),
    );
    const f = await only([issue()], holds);
    expect(f.status).toBe("tracking");
    expect(f.detail.heldReason).toBe("owner");
  });

  it("releases either hold when the culprit changes", async () => {
    for (const kind of ["owner", "outside"]) {
      const f = await only([issue({ culprit: "src/b.ts" })], [hold(kind)]);
      expect(f.status).toBe("open");
      expect(f.detail.openedReason).toBe("moved");
    }
  });
});

describe("reliability findings are not the provider's", () => {
  it("leaves them alone though the provider does not list them", async () => {
    const prior: PriorFinding[] = ["open", "tracking"].map((status, i) => ({
      fingerprint: `reliability-eviction_count-api-0000000${i}`,
      status,
    }));
    const result = await scan([], prior);
    expect(result.findings).toEqual([]);
    expect(result.metrics.resolved).toBe(0);
    expect(result.outcome).toBe("no_op");
  });
});
