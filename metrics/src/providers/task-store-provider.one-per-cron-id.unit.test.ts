/**
 * metrics/src/providers/task-store-provider.one-per-cron-id.unit.test.ts
 * Unit: onePerCronId — the all-accounts system-cron listing repeats an id
 * once per account (SCPA-1.3); the metrics rows keep one per id.
 */

import { describe, expect, test } from "bun:test";
import { onePerCronId } from "./task-store-provider.ts";

describe("onePerCronId (SCPA-1.3)", () => {
  test("collapses an all-accounts listing to one row per id, enabled if any account enables it", () => {
    const row = (accountId: string, id: string, enabled: boolean) => ({
      id,
      accountId,
      name: id,
      schedule: "0 7 * * *",
      enabled,
    });
    const out = onePerCronId([
      row("acct-a", "docs-freshness", false),
      row("acct-b", "docs-freshness", true),
      row("acct-a", "dep-audit", false),
      row("acct-b", "dep-audit", false),
    ]);
    expect(out.map((d) => [d.id, d.enabled])).toEqual([
      ["docs-freshness", true],
      ["dep-audit", false],
    ]);
  });
});
