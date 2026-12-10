/**
 * scripts/seed-dev-account.unit.test.ts
 * Unit tests for the local-dev admin account seeder, via an injected store
 * double — no real DB.
 */

import { describe, expect, test } from "bun:test";
import {
  type AccountStore,
  DEV_ACCOUNT_ID,
  DEV_ACCOUNT_MAX_AGENTS,
  seedDevAccount,
} from "./seed-dev-account.ts";

describe("seedDevAccount", () => {
  test("upserts the default account active with the dev agent quota", async () => {
    const rows: Array<{ id: string; maxAgents: number }> = [];
    const store: AccountStore = {
      async upsertActive(row) {
        rows.push(row);
      },
    };

    await seedDevAccount(store);

    expect(rows).toEqual([
      { id: DEV_ACCOUNT_ID, maxAgents: DEV_ACCOUNT_MAX_AGENTS },
    ]);
  });

  test("uses the id the local task store stamped before accounts were required", () => {
    expect(DEV_ACCOUNT_ID).toBe("default");
  });

  test("propagates a store failure so the hitl preflight step fails", async () => {
    const store: AccountStore = {
      async upsertActive() {
        throw new Error('relation "Account" does not exist');
      },
    };

    await expect(seedDevAccount(store)).rejects.toThrow("Account");
  });
});
