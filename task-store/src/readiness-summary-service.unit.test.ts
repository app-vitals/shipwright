/**
 * task-store/src/readiness-summary-service.unit.test.ts
 * The catalogue-version rule: a snapshot from an older catalogue is stale, and
 * one holding a check id the catalogue no longer has still loads and displays.
 * Prisma and the system-cron service are in-memory doubles.
 */

import { describe, expect, it } from "bun:test";
import { FixedClock } from "./clock.ts";
import type { PrismaClient } from "./index.ts";
import {
  isOldCatalogue,
  ReadinessSummaryService,
} from "./readiness-summary-service.ts";
import type { SystemCronServiceLike } from "./system-cron-service.ts";

const NOW = new Date("2026-11-28T12:00:00.000Z");

describe("isOldCatalogue", () => {
  it("treats version 1 as old", () => {
    expect(isOldCatalogue("1")).toBe(true);
  });
  it("treats version 2 as old", () => {
    expect(isOldCatalogue("2")).toBe(true);
  });
  it("treats version 3 as old", () => {
    expect(isOldCatalogue("3")).toBe(true);
  });
  it("treats version 4 as old", () => {
    expect(isOldCatalogue("4")).toBe(true);
  });
  it("treats version 5 as old", () => {
    expect(isOldCatalogue("5")).toBe(true);
  });
  it("treats the current version as current", () => {
    expect(isOldCatalogue("6")).toBe(false);
  });
  it("treats a newer version as current", () => {
    expect(isOldCatalogue("7")).toBe(false);
  });
  it("treats a missing or unparseable version as current (never re-read as old)", () => {
    expect(isOldCatalogue(undefined)).toBe(false);
    expect(isOldCatalogue(null)).toBe(false);
    expect(isOldCatalogue("")).toBe(false);
    expect(isOldCatalogue("x")).toBe(false);
  });
});

describe("a snapshot with a removed check id", () => {
  it("loads, keeps its level, lists the check by id and awaits a re-score", async () => {
    const snapshot = {
      id: "s1",
      accountId: "default",
      repo: "org/repo",
      commitSha: "a",
      level: 3,
      catalogueVersion: "5",
      measuredAt: NOW,
      checks: [
        {
          id: "patterns-declared",
          level: 4,
          result: "fail",
          owner: "entropy-patrol",
          reason: "no enforce pattern declared by the repo",
        },
      ],
    };
    const prisma = {
      readinessSnapshot: { findMany: async () => [snapshot] },
      repoCronRun: { findMany: async () => [] },
      task: { findMany: async () => [] },
    } as unknown as PrismaClient;
    const crons = {
      list: async () => [],
    } as unknown as SystemCronServiceLike;

    const summary = await new ReadinessSummaryService(
      prisma,
      crons,
      FixedClock(NOW),
    ).summary({ accountId: null, repos: null } as never);

    expect(summary.rescorePendingCount).toBe(1);
    expect(summary.repos).toHaveLength(1);
    expect(summary.repos[0]).toMatchObject({
      repo: "org/repo",
      level: 3,
      catalogueVersion: 5,
      rescorePending: true,
      failingChecks: [
        {
          id: "patterns-declared",
          title: "patterns-declared",
          reason: "no enforce pattern declared by the repo",
        },
      ],
    });
  });
});
