/**
 * account-consistency-2.1 — the shared account selector on the Tasks page:
 * admins see it and can pick an account (forwarded to the task store as
 * `?accountId=`); unknown accounts are rejected with 400. The selection
 * survives the page's own links and filter forms, and an owner/member asking
 * for another account gets 403.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { makeSessionCookie } from "@app-vitals/agent-admin/admin-ui.fixtures";
import type { CallerScopeResolver } from "@app-vitals/agent-admin/caller-scope";
import {
  type CodingMockDeps,
  createCodingTestApp,
  makeCodingMockDeps,
} from "./admin-ui-coding.fixtures.ts";

const ACCOUNTS = [
  { id: "acme-a", name: "Acme A" },
  { id: "acme-b", name: "Acme B" },
];

const OWNER = "owner@example.com";
const MEMBER = "member@example.com";

const resolver: CallerScopeResolver = async (email, isAdmin) => {
  if (isAdmin) return { kind: "all" };
  if (email === OWNER)
    return {
      kind: "scoped",
      accountId: "acme-a",
      agentIds: ["agt-a"],
      role: "owner",
    };
  return {
    kind: "scoped",
    accountId: "acme-a",
    agentIds: ["agt-a"],
    role: "member",
  };
};

const AGENTS = [{ id: "agt-a", name: "Agent A", repos: ["org/x"] }];

/** Every href / form action + hidden-input set on the page, decoded. */
function hrefs(html: string): string[] {
  return [...html.matchAll(/href="([^"]+)"/g)].map((m) =>
    (m[1] ?? "").replaceAll("&amp;", "&"),
  );
}

describe("admin UI account selector (account-consistency-2.1)", () => {
  let cookie: string;
  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  function build() {
    const seen: (string | undefined)[] = [];
    const app = createCodingTestApp(
      makeCodingMockDeps({
        listAccounts: async () => ACCOUNTS,
        fetchTaskStoreTasks: async (_p, accountId) => {
          seen.push(accountId);
          return { tasks: [], total: 0, limit: 50 };
        },
      }),
    );
    const get = (path: string) =>
      app.request(path, { headers: { Cookie: `admin_session=${cookie}` } });
    return { get, seen };
  }

  it("renders the selector for admins, preserving other params", async () => {
    const { get } = build();
    const html = await (await get("/admin/tasks?view=table&repo=org/x")).text();
    expect(html).toContain('data-testid="account-selector"');
    expect(html).toContain('<option value="acme-a">Acme A</option>');
    expect(html).toContain('name="view" value="table"');
    expect(html).toContain('name="repo" value="org/x"');
  });

  it("forwards the selected account to the task store", async () => {
    const { get, seen } = build();
    const html = await (await get("/admin/tasks?account=acme-b")).text();
    expect(html).toContain('<option value="acme-b" selected>Acme B</option>');
    expect(seen).toContain("acme-b");
  });

  it("rejects an unknown account with 400", async () => {
    const { get } = build();
    expect((await get("/admin/tasks?account=nope")).status).toBe(400);
  });

  describe("when the account lookup fails", () => {
    function buildFailing() {
      let calls = 0;
      const app = createCodingTestApp(
        makeCodingMockDeps({
          listAccounts: async () => {
            calls++;
            throw new Error("accounts service down");
          },
          fetchTaskStoreTasks: async () => ({ tasks: [], total: 0, limit: 50 }),
        }),
      );
      const get = (path: string) =>
        app.request(path, { headers: { Cookie: `admin_session=${cookie}` } });
      return { get, calls: () => calls };
    }

    it("returns 503 (not 400) for an explicit ?account=<id>", async () => {
      const { get } = buildFailing();
      const res = await get("/admin/tasks?account=acme-b");
      expect(res.status).toBe(503);
    });

    it("still renders the all-accounts page without ?account=", async () => {
      const { get, calls } = buildFailing();
      expect((await get("/admin/tasks")).status).toBe(200);
      expect((await get("/admin/tasks?account=all")).status).toBe(200);
      // One lookup per request — the quick-add choices reuse it.
      expect(calls()).toBe(2);
    });
  });

  it("keeps the selected account on the table view's links and filter form", async () => {
    const { get } = build();
    const html = await (
      await get("/admin/tasks?view=table&account=acme-b&state=ready")
    ).text();
    const links = hrefs(html);
    // State tabs.
    for (const state of ["ready", "in_progress", "blocked", "closed"]) {
      const tab = links.find(
        (h) => h.startsWith("/admin/tasks?") && h.includes(`state=${state}`),
      );
      expect(tab).toBeDefined();
      expect(new URL(tab ?? "", "http://x").searchParams.get("account")).toBe(
        "acme-b",
      );
    }
    // Filter form carries the account as a hidden input.
    expect(html).toContain(
      '<input type="hidden" name="account" value="acme-b" />',
    );
  });

  it("keeps the selected account on the table pager", async () => {
    const app = createCodingTestApp(
      makeCodingMockDeps({
        listAccounts: async () => ACCOUNTS,
        fetchTaskStoreTasks: async () => ({
          tasks: [{ id: "T1", title: "One", status: "pending" }],
          total: 2,
          limit: 1,
          nextCursor: "next-c",
        }),
      } as unknown as Partial<CodingMockDeps>),
    );
    const html = await (
      await app.request("/admin/tasks?view=table&account=acme-b", {
        headers: { Cookie: `admin_session=${cookie}` },
      })
    ).text();
    const next = hrefs(html).find((h) => h.includes("cursor=next-c"));
    expect(next).toBeDefined();
    expect(new URL(next ?? "", "http://x").searchParams.get("account")).toBe(
      "acme-b",
    );
  });

  it("keeps the selected account on the board's Table view link and filter form", async () => {
    const { get } = build();
    const html = await (await get("/admin/tasks?account=acme-b")).text();
    const tableView = hrefs(html).find((h) => h.includes("view=table"));
    expect(tableView).toBeDefined();
    expect(
      new URL(tableView ?? "", "http://x").searchParams.get("account"),
    ).toBe("acme-b");
    expect(html).toContain(
      '<input type="hidden" name="account" value="acme-b" />',
    );
  });

  it("does not carry board more_<column> cursors across an account switch", async () => {
    const { get } = build();
    const html = await (
      await get("/admin/tasks?account=acme-a&more_ready=c1.c2&repo=org/x")
    ).text();
    const selector = html.slice(
      html.indexOf('data-testid="account-selector"'),
      html.indexOf("</form>", html.indexOf('data-testid="account-selector"')),
    );
    expect(selector).toContain('name="repo" value="org/x"');
    expect(selector).not.toContain("more_ready");
  });

  describe("owners and members are pinned to their account", () => {
    function buildScoped() {
      return createCodingTestApp(
        makeCodingMockDeps({
          callerScopeResolver: resolver,
          listAccounts: async () => ACCOUNTS,
          agentService: {
            listAll: async () => AGENTS,
            listByIds: async (ids: string[]) =>
              AGENTS.filter((a) => ids.includes(a.id)),
            listOptions: async () => AGENTS,
            searchByName: async () => [],
            getDetail: async (id: string) =>
              AGENTS.find((a) => a.id === id) ?? null,
          },
          fetchTaskStoreTasks: async () => ({ tasks: [], total: 0, limit: 50 }),
        } as unknown as Partial<CodingMockDeps>),
      );
    }
    async function getAs(email: string, path: string) {
      const c = await makeSessionCookie(undefined, "sub", email, false);
      return buildScoped().request(path, {
        headers: { Cookie: `admin_session=${c}` },
      });
    }

    for (const [role, email] of [
      ["owner", OWNER],
      ["member", MEMBER],
    ] as const) {
      it(`${role}: another account is 403`, async () => {
        expect((await getAs(email, "/admin/tasks?account=acme-b")).status).toBe(
          403,
        );
        expect((await getAs(email, "/admin/tasks?account=all")).status).toBe(
          403,
        );
      });

      it(`${role}: their own account (or none) renders without a selector`, async () => {
        for (const path of ["/admin/tasks", "/admin/tasks?account=acme-a"]) {
          const res = await getAs(email, path);
          expect(res.status).toBe(200);
          expect(await res.text()).not.toContain(
            'data-testid="account-selector"',
          );
        }
      });
    }
  });
});
