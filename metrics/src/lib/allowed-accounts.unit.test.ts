import { describe, expect, test } from "bun:test";
import type { AccountsClient, PrincipalRecord } from "./accounts-client.ts";
import {
  AccountSelectionError,
  resolveAccountSelection,
  resolveAllowedAccounts,
} from "./allowed-accounts.ts";
import { ForbiddenError } from "./errors.ts";

function client(
  lookup: (id: string) => Promise<PrincipalRecord | null>,
): Pick<AccountsClient, "lookupPrincipal"> {
  return { lookupPrincipal: lookup };
}

describe("resolveAllowedAccounts", () => {
  const never = client(async () => {
    throw new Error("must not be called");
  });

  test("bearer callers get all accounts without a lookup", async () => {
    expect(await resolveAllowedAccounts({ kind: "bearer" }, never)).toEqual({
      kind: "all",
    });
  });

  test("platform admin session gets all accounts without a lookup", async () => {
    expect(
      await resolveAllowedAccounts(
        { kind: "session", userId: "u1", isAdmin: true },
        never,
      ),
    ).toEqual({ kind: "all" });
  });

  for (const role of ["owner", "member"] as const) {
    test(`${role} is pinned to their own account`, async () => {
      const c = client(async (id) => ({ id, accountId: "acc-1", role }));
      expect(
        await resolveAllowedAccounts(
          { kind: "session", userId: "u1", isAdmin: false },
          c,
        ),
      ).toEqual({ kind: "pinned", accountId: "acc-1" });
    });
  }

  test("failed lookup is 403, never all", async () => {
    const c = client(async () => {
      throw new Error("platform down");
    });
    await expect(
      resolveAllowedAccounts(
        { kind: "session", userId: "u1", isAdmin: false },
        c,
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  test("unknown user, no account, or no role is 403", async () => {
    const cases: Array<PrincipalRecord | null> = [
      null,
      { id: "u1", accountId: null, role: null },
      { id: "u1", accountId: "acc-1", role: null },
      { id: "u1", accountId: undefined, role: "owner" },
    ];
    for (const p of cases) {
      await expect(
        resolveAllowedAccounts(
          { kind: "session", userId: "u1", isAdmin: false },
          client(async () => p),
        ),
      ).rejects.toBeInstanceOf(ForbiddenError);
    }
  });
});

describe("resolveAccountSelection", () => {
  const list = async () => [{ id: "a" }, { id: "b" }];

  test("absent or 'all' means the caller's full set", async () => {
    expect(
      await resolveAccountSelection({ kind: "all" }, undefined, list),
    ).toBe(null);
    expect(await resolveAccountSelection({ kind: "all" }, "all", list)).toBe(
      null,
    );
    expect(
      await resolveAccountSelection(
        { kind: "pinned", accountId: "a" },
        undefined,
        list,
      ),
    ).toBe("a");
  });

  test("all-account callers may pick a known account; unknown is 400", async () => {
    expect(await resolveAccountSelection({ kind: "all" }, "b", list)).toBe("b");
    const err = await resolveAccountSelection(
      { kind: "all" },
      "zzz",
      list,
    ).catch((e) => e);
    expect(err).toBeInstanceOf(AccountSelectionError);
    expect(err.status).toBe(400);
  });

  test("pinned callers may only pick their own account; others are 403", async () => {
    const pinned = { kind: "pinned", accountId: "a" } as const;
    expect(await resolveAccountSelection(pinned, "a", list)).toBe("a");
    const err = await resolveAccountSelection(pinned, "b", list).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(AccountSelectionError);
    expect(err.status).toBe(403);
  });

  test("an account list failure surfaces as an error, not a silent pass", async () => {
    await expect(
      resolveAccountSelection({ kind: "all" }, "a", async () => {
        throw new Error("down");
      }),
    ).rejects.toThrow("down");
  });
});
