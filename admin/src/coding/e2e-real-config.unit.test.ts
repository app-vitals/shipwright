/**
 * admin/src/coding/e2e-real-config.unit.test.ts
 * The real harness reads the task store with an admin token; every read names
 * its account (or asks for all accounts on purpose).
 */

import { describe, expect, test } from "bun:test";
import {
  ACCOUNT_A,
  TASK_STORE_URL,
  taskStoreUrlFor,
} from "../../e2e/real/config.ts";
import { taskStoreEnv } from "../../e2e/real/harness.ts";

describe("taskStoreUrlFor", () => {
  test("adds the account to a path", () => {
    expect(taskStoreUrlFor("/tasks/t1", ACCOUNT_A)).toBe(
      `${TASK_STORE_URL}/tasks/t1?accountId=${ACCOUNT_A}`,
    );
  });

  test("appends to an existing query", () => {
    expect(taskStoreUrlFor("/sessions?state=all", ACCOUNT_A)).toBe(
      `${TASK_STORE_URL}/sessions?state=all&accountId=${ACCOUNT_A}`,
    );
  });

  test("`all` sends no account", () => {
    expect(taskStoreUrlFor("/sessions", "all")).toBe(
      `${TASK_STORE_URL}/sessions`,
    );
  });
});

describe("harness task-store env", () => {
  test("seeds only the admin token; accounts come from the seeded rows", () => {
    const env = taskStoreEnv("postgres://x");
    expect(env.TASK_STORE_SEED_ADMIN_TOKEN).toBeTruthy();
    expect(Object.keys(env).some((k) => k.includes("ACCOUNT"))).toBe(false);
  });
});
