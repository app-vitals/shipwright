/**
 * Invariant: every readiness catalogue owner is the id of a seeded system cron
 * (except the interim `operator` owner), so the summary's ownerRunning lookup
 * and the scorer share one mapping.
 */
import { describe, expect, it } from "bun:test";
import { READINESS_CATALOGUE } from "./readiness-catalogue.ts";
import { DEFAULT_SYSTEM_CRONS } from "../../../task-store/src/system-cron-service.ts";

describe("readiness catalogue owners", () => {
  it("every owner except the interim operator is a seeded system-cron id", () => {
    const cronIds = new Set(DEFAULT_SYSTEM_CRONS.map((c) => c.id));
    const owners = new Set(READINESS_CATALOGUE.map((c) => c.owner));
    for (const owner of owners) {
      if (owner === "operator") continue;
      expect(cronIds.has(owner)).toBe(true);
    }
  });

  it("only owner-crons-running keeps the operator owner", () => {
    const operated = READINESS_CATALOGUE.filter(
      (c) => c.owner === "operator",
    ).map((c) => c.id);
    expect(operated).toEqual(["owner-crons-running"]);
  });
});
