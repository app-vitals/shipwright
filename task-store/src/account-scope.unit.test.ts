/**
 * task-store/src/account-scope.unit.test.ts
 *
 * isAccountScoped(): any string — including the empty no-access sentinel —
 * restricts to an account; only null/undefined (admin) is unrestricted.
 *
 * account-consistency-7.1: resolveWriteAccountId, resolveCreateAccountId and
 * resolveSessionAccountId never fall back to the default account. An admin
 * token with no resolvable account is a 422 naming accountId.
 */

import { describe, expect, it } from "bun:test";
import type { Context } from "hono";
import type { AccountLookup } from "./account-lookup.ts";
import {
  isAccountScoped,
  resolveCreateAccountId,
  resolveSessionAccountId,
  resolveWriteAccountId,
} from "./account-scope.ts";
import type { TaskStoreAuthEnv } from "./auth.ts";
import { NO_ACCESS_ACCOUNT_ID } from "./auth.ts";
import { AccountChoiceRequiredError, NotFoundError } from "./errors.ts";

/** A minimal request context: the caller's account and the query string. */
function ctx(
  callerAccountId: string | null,
  query: Record<string, string> = {},
): Context<TaskStoreAuthEnv> {
  return {
    get: (key: string) => (key === "accountId" ? callerAccountId : undefined),
    req: { query: (key: string) => query[key] },
  } as unknown as Context<TaskStoreAuthEnv>;
}

function expectAccountRequired(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(AccountChoiceRequiredError);
  const err = caught as AccountChoiceRequiredError;
  expect(err.statusCode).toBe(422);
  expect(err.message).toContain("accountId");
  expect(err.details.reason).toBe("account_required");
}

async function expectAccountRequiredAsync(
  promise: Promise<unknown>,
): Promise<void> {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expectAccountRequired(() => {
    throw err;
  });
}

const singleAccountLookup: AccountLookup = async (repos) => ({
  repos: repos.map((repo) => ({ repo, accountIds: ["acct-solo"] })),
  singleAccount: true,
  singleAccountId: "acct-solo",
});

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

describe("resolveWriteAccountId", () => {
  it("pins an agent token to its own account, ignoring ?accountId= and the body", () => {
    expect(
      resolveWriteAccountId(ctx("acct-x", { accountId: "other" }), "body"),
    ).toBe("acct-x");
  });
  it("passes the no-access sentinel through for the caller to refuse", () => {
    expect(resolveWriteAccountId(ctx(NO_ACCESS_ACCOUNT_ID))).toBe(
      NO_ACCESS_ACCOUNT_ID,
    );
  });
  it("uses an admin's body accountId before ?accountId=", () => {
    expect(
      resolveWriteAccountId(ctx(null, { accountId: "acct-q" }), "acct-b"),
    ).toBe("acct-b");
  });
  it("uses an admin's ?accountId= when the body has none", () => {
    expect(resolveWriteAccountId(ctx(null, { accountId: "acct-q" }))).toBe(
      "acct-q",
    );
    expect(resolveWriteAccountId(ctx(null, { accountId: "acct-q" }), "")).toBe(
      "acct-q",
    );
  });
  it("answers 422 naming accountId for an admin with no account", () => {
    expectAccountRequired(() => resolveWriteAccountId(ctx(null)));
    expectAccountRequired(() => resolveWriteAccountId(ctx(null), 7));
  });
});

describe("resolveCreateAccountId", () => {
  it("pins an agent token to its own account", async () => {
    expect(
      await resolveCreateAccountId(ctx("acct-x"), ["org/a"], undefined),
    ).toBe("acct-x");
  });
  it("uses an admin's ?accountId= without a lookup", async () => {
    expect(
      await resolveCreateAccountId(
        ctx(null, { accountId: "acct-q" }),
        ["org/a"],
        undefined,
      ),
    ).toBe("acct-q");
  });
  it("asks the lookup when the admin names no account", async () => {
    expect(
      await resolveCreateAccountId(ctx(null), ["org/a"], singleAccountLookup),
    ).toBe("acct-solo");
  });
  it("answers 422 naming accountId with no lookup configured", async () => {
    await expectAccountRequiredAsync(
      resolveCreateAccountId(ctx(null), ["org/a"], undefined),
    );
  });
});

describe("resolveSessionAccountId", () => {
  it("pins an agent token to its own account", async () => {
    expect(
      await resolveSessionAccountId(ctx("acct-x"), "s", async () => ["a", "b"]),
    ).toBe("acct-x");
  });
  it("uses an admin's ?accountId=", async () => {
    expect(
      await resolveSessionAccountId(
        ctx(null, { accountId: "acct-q" }),
        "s",
        undefined,
      ),
    ).toBe("acct-q");
  });
  it("uses the one account holding the slug", async () => {
    expect(
      await resolveSessionAccountId(ctx(null), "s", async () => ["acct-a"]),
    ).toBe("acct-a");
  });
  it("answers 422 listing the accounts when several hold the slug", async () => {
    const err = await resolveSessionAccountId(ctx(null), "s", async () => [
      "b",
      "a",
    ]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AccountChoiceRequiredError);
    expect((err as AccountChoiceRequiredError).details.accountIds).toEqual([
      "a",
      "b",
    ]);
  });
  it("answers 404 when no account holds the slug (no default account)", async () => {
    const err = await resolveSessionAccountId(
      ctx(null),
      "s",
      async () => [],
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundError);
  });
  it("answers 422 naming accountId with no slug lookup configured", async () => {
    await expectAccountRequiredAsync(
      resolveSessionAccountId(ctx(null), "s", undefined),
    );
  });
});
