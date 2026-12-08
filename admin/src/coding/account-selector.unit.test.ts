import { describe, expect, it } from "bun:test";
import {
  ACCOUNT_COOKIE,
  AccountSelectionError,
  renderAccountSelector,
  resolveSelectedAccount,
  withAccountParam,
} from "./account-selector.ts";
import type { RoleViewScope } from "./view-scope.ts";

const accounts = [
  { id: "b-id", name: "Beta" },
  { id: "a-id", name: "Alpha" },
];
const admin: RoleViewScope = { kind: "all" };
const owner: RoleViewScope = {
  kind: "account",
  accountId: "a-id",
  agentIds: [],
};
const member: RoleViewScope = {
  kind: "member",
  agentIds: ["x"],
  repos: [],
  accountId: "a-id",
};
const none: RoleViewScope = { kind: "none" };

function status(fn: () => unknown): number | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof AccountSelectionError ? e.status : undefined;
  }
  return undefined;
}

describe("resolveSelectedAccount", () => {
  it("admin: no param or 'all' selects every account", () => {
    expect(resolveSelectedAccount(admin, {}, accounts)).toEqual({
      accountId: null,
      allowed: ["b-id", "a-id"],
    });
    expect(
      resolveSelectedAccount(admin, { account: "all" }, accounts).accountId,
    ).toBeNull();
  });

  it("admin: picks one known account", () => {
    expect(
      resolveSelectedAccount(
        admin,
        new URLSearchParams("account=b-id"),
        accounts,
      ).accountId,
    ).toBe("b-id");
  });

  it("admin: unknown account is 400", () => {
    expect(
      status(() =>
        resolveSelectedAccount(admin, { account: "nope" }, accounts),
      ),
    ).toBe(400);
  });

  it("admin single-account page falls back to first by name", () => {
    const r = resolveSelectedAccount(admin, {}, accounts, {
      requireSingle: true,
    });
    expect(r.accountId).toBe("a-id");
    expect(
      status(() =>
        resolveSelectedAccount(admin, { account: "all" }, accounts, {
          requireSingle: true,
        }),
      ),
    ).toBe(400);
    expect(
      resolveSelectedAccount(admin, {}, [], { requireSingle: true }).accountId,
    ).toBeNull();
  });

  it("owner and member are pinned; other accounts are 403", () => {
    for (const v of [owner, member]) {
      expect(resolveSelectedAccount(v, {}, accounts)).toEqual({
        accountId: "a-id",
        allowed: ["a-id"],
      });
      expect(
        resolveSelectedAccount(v, { account: "a-id" }, accounts).accountId,
      ).toBe("a-id");
      expect(
        status(() => resolveSelectedAccount(v, { account: "b-id" }, accounts)),
      ).toBe(403);
      expect(
        status(() => resolveSelectedAccount(v, { account: "all" }, accounts)),
      ).toBe(403);
    }
  });

  it("no scope: nothing allowed, any selection is 403", () => {
    expect(resolveSelectedAccount(none, {}, accounts)).toEqual({
      accountId: null,
      allowed: [],
    });
    expect(
      status(() => resolveSelectedAccount(none, { account: "a-id" }, accounts)),
    ).toBe(403);
  });
});

describe("resolveSelectedAccount cookie", () => {
  it("admin: falls back to a known cookie account when ?account= is absent", () => {
    expect(
      resolveSelectedAccount(admin, {}, accounts, { cookie: "b-id" }).accountId,
    ).toBe("b-id");
  });

  it("admin: a cookie 'all' selects every account", () => {
    expect(
      resolveSelectedAccount(admin, {}, accounts, { cookie: "all" }).accountId,
    ).toBeNull();
  });

  it("admin: explicit ?account= or all overrides the cookie", () => {
    expect(
      resolveSelectedAccount(admin, { account: "a-id" }, accounts, {
        cookie: "b-id",
      }).accountId,
    ).toBe("a-id");
    expect(
      resolveSelectedAccount(admin, { account: "all" }, accounts, {
        cookie: "b-id",
      }).accountId,
    ).toBeNull();
  });

  it("admin: an unknown cookie is silently ignored (never 400)", () => {
    expect(
      resolveSelectedAccount(admin, {}, accounts, { cookie: "gone" }).accountId,
    ).toBeNull();
  });

  it("admin: an explicit unknown ?account= is still 400 despite a good cookie", () => {
    expect(
      status(() =>
        resolveSelectedAccount(admin, { account: "gone" }, accounts, {
          cookie: "a-id",
        }),
      ),
    ).toBe(400);
  });

  it("requireSingle: cookie 'all' falls back to the first account by name", () => {
    expect(
      resolveSelectedAccount(admin, {}, accounts, {
        requireSingle: true,
        cookie: "all",
      }).accountId,
    ).toBe("a-id");
    expect(
      resolveSelectedAccount(admin, {}, accounts, {
        requireSingle: true,
        cookie: "b-id",
      }).accountId,
    ).toBe("b-id");
  });

  it("owner and member ignore the cookie entirely", () => {
    for (const v of [owner, member]) {
      expect(
        resolveSelectedAccount(v, {}, accounts, { cookie: "b-id" }).accountId,
      ).toBe("a-id");
    }
    expect(
      resolveSelectedAccount(none, {}, accounts, { cookie: "b-id" }).accountId,
    ).toBeNull();
  });
});

describe("renderAccountSelector (navbar)", () => {
  it("renders All accounts plus every account, keeping the test id", () => {
    const html = renderAccountSelector({ accounts });
    expect(html).toContain('data-testid="account-selector"');
    expect(html).toContain('<option value="all">All accounts</option>');
    expect(html).toContain('<option value="b-id">Beta</option>');
    expect(html).toContain('<option value="a-id">Alpha</option>');
    expect(html).not.toContain("<form");
  });

  it("wires cookie + ?account= navigation and resets paging in the script", () => {
    const html = renderAccountSelector({ accounts });
    expect(html).toContain("<script>");
    expect(html).toContain(`"${ACCOUNT_COOKIE}"`);
    expect(html).toContain('"account"');
    expect(html).toContain('["cursor","prev"]');
    expect(html).toContain('"more_"');
    expect(html).toContain("SameSite=Lax");
  });

  it("escapes account ids and names", () => {
    const html = renderAccountSelector({
      accounts: [{ id: '"><x', name: "<b>" }],
    });
    expect(html).toContain("&lt;b&gt;");
    expect(html).not.toContain("<b>");
    expect(html).not.toContain('"><x');
  });
});

describe("withAccountParam", () => {
  it("sets or clears the account", () => {
    const p = new URLSearchParams("a=1");
    expect(withAccountParam(p, "x").toString()).toBe("a=1&account=x");
    expect(
      withAccountParam(new URLSearchParams("account=x"), null).toString(),
    ).toBe("");
  });
});
