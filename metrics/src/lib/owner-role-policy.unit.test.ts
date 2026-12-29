/**
 * lib/owner-role-policy.unit.test.ts
 * The owner-role rules over every principal shape.
 */

import { describe, expect, test } from "bun:test";
import type { PrincipalRecord } from "./accounts-client.ts";
import {
  isAdminAudience,
  isDeniedOwnerGatedPage,
  mayUseOwnerGatedApi,
} from "./owner-role-policy.ts";

const owner: PrincipalRecord = { id: "u", accountId: "a", role: "owner" };
const member: PrincipalRecord = { id: "u", accountId: "a", role: "member" };
const nullRole: PrincipalRecord = { id: "u", role: null };
const noRole: PrincipalRecord = { id: "u" };

describe("isAdminAudience", () => {
  test("a platform admin is an admin viewer whatever the principal", () => {
    for (const p of [owner, member, nullRole, noRole, null, undefined]) {
      expect(isAdminAudience(true, p)).toBe(true);
    }
  });

  test("otherwise only an owner is", () => {
    expect(isAdminAudience(false, owner)).toBe(true);
    for (const p of [member, nullRole, noRole, null, undefined]) {
      expect(isAdminAudience(false, p)).toBe(false);
    }
  });
});

describe("isDeniedOwnerGatedPage", () => {
  test("admits an owner", () => {
    expect(isDeniedOwnerGatedPage(owner)).toBe(false);
  });

  test("denies a resolved non-owner", () => {
    for (const p of [member, nullRole, noRole]) {
      expect(isDeniedOwnerGatedPage(p)).toBe(true);
    }
  });

  test("does not deny when no principal was looked up", () => {
    expect(isDeniedOwnerGatedPage(null)).toBe(false);
    expect(isDeniedOwnerGatedPage(undefined)).toBe(false);
  });
});

describe("mayUseOwnerGatedApi", () => {
  test("admits only an owner, and refuses an unknown principal", () => {
    expect(mayUseOwnerGatedApi(owner)).toBe(true);
    for (const p of [member, nullRole, noRole, null, undefined]) {
      expect(mayUseOwnerGatedApi(p)).toBe(false);
    }
  });
});
