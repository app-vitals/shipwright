/**
 * Invariant: every readiness catalogue owner is the id of a seeded system cron,
 * so the summary's ownerRunning lookup and the scorer share one mapping.
 */
import { describe, expect, it } from "bun:test";
import { DEFAULT_SYSTEM_CRONS } from "../../../task-store/src/system-cron-service.ts";
import {
  CRON_JOINS_AT,
  READINESS_CATALOGUE,
  READINESS_OWNERS,
} from "./readiness-catalogue.ts";

describe("readiness catalogue owners", () => {
  const cronIds = new Set(DEFAULT_SYSTEM_CRONS.map((c) => c.id));

  it("every owner is a seeded system-cron id", () => {
    for (const owner of new Set(READINESS_CATALOGUE.map((c) => c.owner))) {
      expect(cronIds.has(owner)).toBe(true);
    }
  });

  it("every READINESS_OWNERS entry is seeded and has a joins-at level", () => {
    for (const owner of READINESS_OWNERS) {
      expect(cronIds.has(owner)).toBe(true);
      expect(CRON_JOINS_AT[owner]).toBeGreaterThanOrEqual(1);
    }
  });

  it("no check has the retired operator owner", () => {
    expect(
      READINESS_CATALOGUE.filter((c) => (c.owner as string) === "operator"),
    ).toEqual([]);
  });
});
