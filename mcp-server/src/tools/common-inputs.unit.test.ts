import { describe, expect, it } from "bun:test";
import { z } from "zod";
import {
  accountInput,
  buildFilters,
  cursorInput,
  limitInput,
  periodInput,
  periodQuery,
  rejectUnsupported,
  repoInput,
  resolveAccount,
  resolvePeriod,
} from "./common-inputs.ts";
import { ToolInputError } from "./errors.ts";
import type { ToolContext } from "./registry.ts";

const ACCOUNTS = [
  { id: "a1", name: "Acme" },
  { id: "a2", name: "Globex" },
  { id: "a3", name: "dup" },
  { id: "a4", name: "DUP" },
];

function ctxWith(clock: { t: number }, calls: string[]): ToolContext {
  return {
    metrics: {
      get: async (path: string) => {
        calls.push(path);
        return { accounts: ACCOUNTS };
      },
    },
    taskStore: {
      get: async (path: string) => {
        calls.push(`ts:${path}`);
        return {};
      },
    },
    now: () => new Date(clock.t),
  } as unknown as ToolContext;
}

describe("resolveAccount", () => {
  it("returns undefined without a request when no account given", async () => {
    const calls: string[] = [];
    const ctx = ctxWith({ t: 0 }, calls);
    expect(await resolveAccount(ctx, undefined)).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("matches by id and by case-insensitive name", async () => {
    const ctx = ctxWith({ t: 0 }, []);
    expect(await resolveAccount(ctx, "a2")).toEqual(ACCOUNTS[1]);
    expect(await resolveAccount(ctx, "aCmE")).toEqual(ACCOUNTS[0]);
  });

  it("lists valid names for an unknown account", async () => {
    const ctx = ctxWith({ t: 0 }, []);
    const err = await resolveAccount(ctx, "nope").catch((e) => e);
    expect(err).toBeInstanceOf(ToolInputError);
    expect(err.message).toContain('"Acme"');
    expect(err.message).toContain('"Globex"');
  });

  it("errors on an ambiguous name and points at ids", async () => {
    const ctx = ctxWith({ t: 0 }, []);
    const err = await resolveAccount(ctx, "Dup").catch((e) => e);
    expect(err.message).toContain("ambiguous");
    expect(err.message).toContain("a3");
    expect(err.message).toContain("a4");
  });

  it("caches the list until the TTL passes", async () => {
    const clock = { t: 1_000_000 };
    const calls: string[] = [];
    const ctx = ctxWith(clock, calls);
    await resolveAccount(ctx, "a1");
    clock.t += 4 * 60_000;
    await resolveAccount(ctx, "a1");
    expect(calls).toEqual(["/metrics/accounts"]);
    clock.t += 2 * 60_000;
    await resolveAccount(ctx, "a1");
    expect(calls).toEqual(["/metrics/accounts", "/metrics/accounts"]);
  });
});

describe("resolvePeriod", () => {
  // 2026-03-10 03:00 UTC is still 2026-03-09 in Los Angeles.
  const now = new Date("2026-03-10T03:00:00Z");

  it("defaults to today in the reporting time zone", () => {
    expect(resolvePeriod({}, now)).toEqual({
      from: "2026-03-09",
      to: "2026-03-09",
      period: "today",
    });
  });

  it("resolves presets inclusive of today", () => {
    expect(resolvePeriod({ period: "7d" }, now)).toMatchObject({
      from: "2026-03-03",
      to: "2026-03-09",
    });
    expect(resolvePeriod({ period: "30d" }, now).from).toBe("2026-02-08");
    expect(resolvePeriod({ period: "90d" }, now).from).toBe("2025-12-10");
  });

  it("accepts a custom range", () => {
    expect(
      resolvePeriod({ from: "2026-03-01", to: "2026-03-05" }, now),
    ).toEqual({ from: "2026-03-01", to: "2026-03-05", period: null });
  });

  it("accepts a one-day range only when the caller opts in", () => {
    const day = { from: "2026-03-05", to: "2026-03-05" };
    expect(resolvePeriod(day, now, { allowOneDay: true })).toEqual({
      ...day,
      period: null,
    });
    expect(() => resolvePeriod(day, now)).toThrow("before");
    expect(() =>
      resolvePeriod({ from: "2026-03-06", to: "2026-03-05" }, now, {
        allowOneDay: true,
      }),
    ).toThrow("after");
  });

  it.each([
    [{ period: "7d", from: "2026-03-01", to: "2026-03-05" }, "not both"],
    [{ from: "2026-03-01" }, "together"],
    [{ from: "2026-02-31", to: "2026-03-05" }, "real"],
    [{ from: "2026-03-05", to: "2026-03-05" }, "before"],
    [{ from: "2026-03-01", to: "2026-03-10" }, "future"],
  ] as const)("rejects %j", (input, text) => {
    expect(() => resolvePeriod(input as never, now)).toThrow(text);
  });
});

describe("periodQuery", () => {
  it("sends a preset (including the default today) as preset only", () => {
    const now = new Date("2026-03-10T03:00:00Z");
    expect(periodQuery(resolvePeriod({}, now))).toEqual({ preset: "today" });
    expect(periodQuery(resolvePeriod({ period: "7d" }, now))).toEqual({
      preset: "7d",
    });
  });

  it("sends a custom range as from/to only", () => {
    expect(
      periodQuery({ from: "2026-03-01", to: "2026-03-05", period: null }),
    ).toEqual({ from: "2026-03-01", to: "2026-03-05" });
  });
});

describe("schema fragments", () => {
  const schema = z.object({
    ...accountInput,
    ...repoInput,
    ...periodInput,
    ...limitInput,
    ...cursorInput,
  });

  it("defaults limit to 25 and caps it at 100", () => {
    expect(schema.parse({}).limit).toBe(25);
    expect(schema.parse({ limit: 100 }).limit).toBe(100);
    expect(schema.safeParse({ limit: 101 }).success).toBe(false);
    expect(schema.safeParse({ limit: 0 }).success).toBe(false);
  });

  it("validates repo, period and date shape", () => {
    expect(schema.safeParse({ repo: ["a/b"] }).success).toBe(true);
    expect(schema.safeParse({ repo: ["ab"] }).success).toBe(false);
    expect(schema.safeParse({ period: "1y" }).success).toBe(false);
    expect(schema.safeParse({ from: "03/01/2026" }).success).toBe(false);
  });
});

describe("rejectUnsupported", () => {
  it("passes supported and unset filters", () => {
    expect(() =>
      rejectUnsupported("t", { account: "x", owner: undefined }, ["account"]),
    ).not.toThrow();
  });

  it("errors on an unsupported filter that is set", () => {
    expect(() =>
      rejectUnsupported("t", { owner: "me", from: "2026-01-01" }, ["account"]),
    ).toThrow(/t does not support the owner, from filter/);
  });
});

describe("buildFilters", () => {
  it("echoes account id/name and resolved dates", () => {
    expect(
      buildFilters({
        account: { id: "a1", name: "Acme" },
        period: { from: "2026-03-03", to: "2026-03-09", period: "7d" },
        limit: 25,
      }),
    ).toEqual({
      account: { id: "a1", name: "Acme" },
      period: "7d",
      from: "2026-03-03",
      to: "2026-03-09",
      timeZone: "America/Los_Angeles",
      limit: 25,
    });
  });

  it("omits filters that were not applied", () => {
    expect(buildFilters({})).toEqual({});
  });
});
