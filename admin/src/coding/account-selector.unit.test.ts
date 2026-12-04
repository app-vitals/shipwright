import { describe, expect, it } from "bun:test";
import {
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

describe("renderAccountSelector", () => {
  const base = {
    accounts,
    selectedAccountId: "a-id",
    action: "/admin/tasks",
    params: new URLSearchParams("status=open&account=b-id&cursor=abc&prev=x"),
  };

  it("renders nothing for non-admins", () => {
    for (const v of [owner, member, none]) {
      expect(renderAccountSelector({ ...base, viewScope: v })).toBe("");
    }
  });

  it("admin: preserves other params, drops account/paging, marks selection", () => {
    const html = renderAccountSelector({ ...base, viewScope: admin });
    expect(html).toContain('name="status" value="open"');
    expect(html).not.toContain('name="cursor"');
    expect(html).not.toContain('name="prev"');
    expect(html).not.toContain('type="hidden" name="account"');
    expect(html).toContain('<option value="a-id" selected>Alpha</option>');
    expect(html).toContain('value="all"');
  });

  it("admin: drops the board's per-account more_<column> cursors", () => {
    const html = renderAccountSelector({
      ...base,
      viewScope: admin,
      params: new URLSearchParams("repo=org/x&more_ready=c1.c2&more_done=c3"),
    });
    expect(html).toContain('name="repo" value="org/x"');
    expect(html).not.toContain("more_");
  });

  it("escapes values and can omit 'All accounts'", () => {
    const html = renderAccountSelector({
      ...base,
      viewScope: admin,
      accounts: [{ id: "x", name: "<b>" }],
      selectedAccountId: null,
      params: new URLSearchParams({ q: '"><script>' }),
      allowAll: false,
    });
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;b&gt;");
    expect(html).not.toContain('value="all"');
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
