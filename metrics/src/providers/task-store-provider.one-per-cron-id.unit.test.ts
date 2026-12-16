/**
 * metrics/src/providers/task-store-provider.one-per-cron-id.unit.test.ts
 * Unit: perAccountCronDefs — the all-accounts system-cron listing repeats an
 * id once per account (SCPA-1.3); since SCPA-4.1 each (account, id) is its own
 * row, and only exact duplicates of one (account, id) collapse.
 */

import { describe, expect, test } from "bun:test";
import { perAccountCronDefs } from "./task-store-provider.ts";

const row = (accountId: string, id: string, enabled: boolean) => ({
  id,
  accountId,
  name: id,
  schedule: "0 7 * * *",
  enabled,
});

describe("perAccountCronDefs (SCPA-4.1)", () => {
  test("keeps the same cron id in two accounts as two defs", () => {
    const out = perAccountCronDefs([
      row("acct-a", "docs-freshness", false),
      row("acct-b", "docs-freshness", true),
      row("acct-a", "dep-audit", false),
      row("acct-b", "dep-audit", false),
    ]);
    expect(out.map((d) => [d.accountId, d.id, d.enabled])).toEqual([
      ["acct-a", "docs-freshness", false],
      ["acct-b", "docs-freshness", true],
      ["acct-a", "dep-audit", false],
      ["acct-b", "dep-audit", false],
    ]);
  });

  test("collapses repeats of one (account, id), enabled if any enables it", () => {
    const out = perAccountCronDefs([
      row("acct-a", "docs-freshness", false),
      row("acct-a", "docs-freshness", true),
    ]);
    expect(out.map((d) => [d.accountId, d.id, d.enabled])).toEqual([
      ["acct-a", "docs-freshness", true],
    ]);
  });
});
