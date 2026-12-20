/**
 * admin/src/coding/coding-principal.unit.test.ts
 */

import { describe, expect, it } from "bun:test";
import { codingPrincipalFromContext } from "./coding-principal.ts";

const reader = (vars: Record<string, unknown>) => ({
  get: (key: string) => vars[key],
});

describe("codingPrincipalFromContext", () => {
  it("builds an admin bearer principal", () => {
    expect(
      codingPrincipalFromContext(
        reader({ isAdmin: true, scope: { kind: "admin" } }),
      ),
    ).toEqual({
      isAdmin: true,
      scope: { kind: "admin" },
      callerEmail: null,
      accountId: null,
    });
  });

  it("carries a platform key scope without admin", () => {
    const p = codingPrincipalFromContext(
      reader({ isAdmin: false, scope: { kind: "platform-read" } }),
    );
    expect(p.isAdmin).toBe(false);
    expect(p.scope?.kind).toBe("platform-read");
  });

  it("carries the session email and owned account", () => {
    expect(
      codingPrincipalFromContext(
        reader({
          isAdmin: false,
          callerEmail: "a@b.co",
          ownedAccountId: "acct-1",
        }),
      ),
    ).toEqual({
      isAdmin: false,
      scope: null,
      callerEmail: "a@b.co",
      accountId: "acct-1",
    });
  });

  it("fails closed: only a literal true is admin; missing vars are null", () => {
    const p = codingPrincipalFromContext(reader({ isAdmin: "true" }));
    expect(p).toEqual({
      isAdmin: false,
      scope: null,
      callerEmail: null,
      accountId: null,
    });
  });
});
