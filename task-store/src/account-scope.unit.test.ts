/**
 * task-store/src/account-scope.unit.test.ts
 *
 * isAccountScoped(): any string — including the empty no-access sentinel —
 * restricts to an account; only null/undefined (admin) is unrestricted.
 */

import { describe, expect, it } from "bun:test";
import { isAccountScoped } from "./account-scope.ts";
import { NO_ACCESS_ACCOUNT_ID } from "./auth.ts";

describe("isAccountScoped", () => {
  it("is true for an account id", () => {
    expect(isAccountScoped("acct-a")).toBe(true);
  });
  it("is true for the empty no-access sentinel", () => {
    expect(isAccountScoped(NO_ACCESS_ACCOUNT_ID)).toBe(true);
    expect(isAccountScoped("")).toBe(true);
  });
  it("is false for null and undefined (admin, unrestricted)", () => {
    expect(isAccountScoped(null)).toBe(false);
    expect(isAccountScoped(undefined)).toBe(false);
  });
});
