/**
 * admin/src/coding/adherence-access-policy.unit.test.ts
 */

import { describe, expect, it } from "bun:test";
import { ForbiddenError } from "@app-vitals/agent-admin/auth";
import { ALL_ACCOUNTS, accountScope } from "./account-scope.ts";
import {
  adherenceAccessKind,
  assertDevTaskAdherenceAccess,
  resolveAdherenceAccount,
  resolveAdherenceScope,
} from "./adherence-access-policy.ts";
import type { CodingPrincipal } from "./coding-principal.ts";

const principal = (p: Partial<CodingPrincipal>): CodingPrincipal => ({
  isAdmin: false,
  scope: null,
  callerEmail: null,
  accountId: null,
  ...p,
});
const admin = principal({ isAdmin: true, scope: { kind: "admin" } as never });
const read = principal({ scope: { kind: "platform-read" } as never });
const ops = principal({ scope: { kind: "platform-ops" } as never });
const owner = principal({ callerEmail: "a@example.com" });
const agent = principal({ scope: { kind: "agent" } as never });

const own = async (email: string) =>
  email === "a@example.com" ? "acct-a" : null;

describe("adherenceAccessKind", () => {
  it("classifies each outcome", () => {
    expect(adherenceAccessKind(admin)).toBe("admin");
    expect(adherenceAccessKind(read)).toBe("platform-read");
    expect(adherenceAccessKind(ops)).toBe("platform-ops");
    expect(adherenceAccessKind(owner)).toBe("own-account");
    expect(adherenceAccessKind(agent)).toBe("own-account");
  });
});

describe("resolveAdherenceAccount", () => {
  it("admin, platform-read and platform-ops pass the requested account through", async () => {
    for (const p of [admin, read, ops]) {
      expect(await resolveAdherenceAccount(p, "acct-z", own)).toBe("acct-z");
      expect(await resolveAdherenceAccount(p, undefined, own)).toBeUndefined();
    }
  });

  it("an own-account caller gets their account, requested or defaulted", async () => {
    expect(await resolveAdherenceAccount(owner, undefined, own)).toBe("acct-a");
    expect(await resolveAdherenceAccount(owner, "acct-a", own)).toBe("acct-a");
  });

  it("is forbidden for another account, no account, or no email", async () => {
    await expect(
      resolveAdherenceAccount(owner, "acct-b", own),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      resolveAdherenceAccount(
        principal({ callerEmail: "none@example.com" }),
        undefined,
        own,
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      resolveAdherenceAccount(agent, undefined, own),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("resolveAdherenceScope", () => {
  it("platform callers get ALL_ACCOUNTS only when they name no account", async () => {
    for (const p of [admin, read, ops]) {
      expect(await resolveAdherenceScope(p, undefined, own)).toBe(ALL_ACCOUNTS);
      expect(await resolveAdherenceScope(p, "acct-z", own)).toEqual(
        accountScope("acct-z"),
      );
    }
  });

  it("an own-account caller is always held to exactly their account", async () => {
    expect(await resolveAdherenceScope(owner, undefined, own)).toEqual(
      accountScope("acct-a"),
    );
    expect(await resolveAdherenceScope(owner, "acct-a", own)).toEqual(
      accountScope("acct-a"),
    );
    await expect(
      resolveAdherenceScope(owner, "acct-b", own),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      resolveAdherenceScope(agent, undefined, own),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("assertDevTaskAdherenceAccess", () => {
  it("admits an admin for every query shape", () => {
    for (const q of [
      {},
      { itemRuns: "all" },
      { itemId: "t" },
      { itemRuns: "all", itemId: "t" },
    ]) {
      expect(() => assertDevTaskAdherenceAccess(admin, q)).not.toThrow();
    }
  });

  it("carve-out: admits platform-read and platform-ops for itemRuns=all without itemId", () => {
    for (const p of [read, ops]) {
      expect(() =>
        assertDevTaskAdherenceAccess(p, { itemRuns: "all" }),
      ).not.toThrow();
    }
  });

  it("carve-out is narrow: platform keys are forbidden otherwise", () => {
    for (const p of [read, ops]) {
      for (const q of [{}, { itemId: "t" }, { itemRuns: "all", itemId: "t" }]) {
        expect(() => assertDevTaskAdherenceAccess(p, q)).toThrow(
          ForbiddenError,
        );
      }
    }
  });

  it("forbids own-account and agent callers, even with itemRuns=all", () => {
    for (const p of [owner, agent]) {
      expect(() =>
        assertDevTaskAdherenceAccess(p, { itemRuns: "all" }),
      ).toThrow(ForbiddenError);
    }
  });
});
