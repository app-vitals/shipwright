/**
 * account-consistency-2.3 — Tasks and PRs filtered by account for platform
 * admins: the selector adds `?accountId=` to the task-store reads, an Account
 * column shows in the admin view, and the selection survives cursor paging,
 * filters and detail links. Owner and member output carries none of it.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import {
  makeSessionCookie,
  SESSION_SECRET,
} from "@app-vitals/agent-admin/admin-ui.fixtures";
import type { CallerScopeResolver } from "@app-vitals/agent-admin/caller-scope";
import {
  type CodingMockDeps,
  createCodingTestApp,
  makeCodingMockDeps,
} from "./admin-ui-coding.fixtures.ts";
import {
  type PrListItem,
  renderPrsPage,
  type TaskItem,
} from "./admin-ui-work-item-pages.ts";

const ACCOUNTS = [
  { id: "acme-a", name: "Acme A" },
  { id: "acme-b", name: "Acme B" },
];
const OWNER = "owner@example.com";
const MEMBER = "member@example.com";

const resolver: CallerScopeResolver = async (email, isAdmin) => {
  if (isAdmin) return { kind: "all" };
  return {
    kind: "scoped",
    accountId: "acme-a",
    agentIds: ["agt-a"],
    role: email === OWNER ? "owner" : "member",
  };
};

const TASKS: TaskItem[] = [
  { id: "TA-1", title: "A task", status: "pending", accountId: "acme-a" },
  { id: "TB-1", title: "B task", status: "pending", accountId: "acme-b" },
];
const prOf = (id: string, accountId: string): PrListItem => ({
  id,
  repo: "org/x",
  prNumber: id === "pr-a" ? 1 : 2,
  staged: false,
  state: "open",
  reviewState: "pending",
  patchCycles: 0,
  reviewCycles: 0,
  accountId,
});
const PRS = [prOf("pr-a", "acme-a"), prOf("pr-b", "acme-b")];

function hrefs(html: string): string[] {
  return [...html.matchAll(/href="([^"]+)"/g)].map((m) =>
    (m[1] ?? "").replaceAll("&amp;", "&"),
  );
}

describe("admin Tasks/PRs account filter (account-consistency-2.3)", () => {
  let adminCookie: string;
  let ownerCookie: string;
  let memberCookie: string;
  beforeAll(async () => {
    adminCookie = await makeSessionCookie();
    ownerCookie = await makeSessionCookie(
      SESSION_SECRET,
      "sub-o",
      OWNER,
      false,
    );
    memberCookie = await makeSessionCookie(
      SESSION_SECRET,
      "sub-m",
      MEMBER,
      false,
    );
  });

  function build(opts: { nextCursor?: string } = {}) {
    const taskCalls: (string | undefined)[] = [];
    const prCalls: (string | undefined)[] = [];
    const app = createCodingTestApp(
      makeCodingMockDeps({
        listAccounts: async () => ACCOUNTS,
        callerScopeResolver: resolver,
        fetchTaskStoreTasks: async (
          _p: URLSearchParams,
          accountId?: string,
        ) => {
          taskCalls.push(accountId);
          const tasks = TASKS.filter(
            (t) => !accountId || t.accountId === accountId,
          );
          return {
            tasks,
            total: tasks.length,
            limit: 50,
            nextCursor: opts.nextCursor,
          };
        },
        fetchTaskStorePrById: async (id: string) =>
          PRS.find((p) => p.id === id) ?? null,
        fetchTaskStorePrs: async (_p: URLSearchParams, accountId?: string) => {
          prCalls.push(accountId);
          const prs = PRS.filter(
            (p) => !accountId || p.accountId === accountId,
          );
          return {
            prs,
            total: prs.length,
            limit: 50,
            nextCursor: opts.nextCursor,
          };
        },
      } as unknown as Partial<CodingMockDeps>),
    );
    const get = (path: string, cookie = adminCookie) =>
      app.request(path, { headers: { Cookie: `admin_session=${cookie}` } });
    return { get, taskCalls, prCalls };
  }

  describe("Tasks table", () => {
    it("all accounts: unscoped read, Account column with both names", async () => {
      const { get, taskCalls } = build();
      const html = await (await get("/admin/tasks?view=table")).text();
      expect(taskCalls).toEqual([undefined]);
      expect(html).toContain("<th>Account</th>");
      expect(html).toContain(">Acme A</td>");
      expect(html).toContain(">Acme B</td>");
    });

    for (const [id, name, other] of [
      ["acme-a", "A task", "B task"],
      ["acme-b", "B task", "A task"],
    ] as const) {
      it(`account=${id}: scoped read, only that account's rows`, async () => {
        const { get, taskCalls } = build();
        const html = await (
          await get(`/admin/tasks?view=table&account=${id}`)
        ).text();
        expect(taskCalls).toContain(id);
        expect(html).toContain(name);
        expect(html).not.toContain(other);
      });
    }

    it("detail links and pager carry the selection", async () => {
      const { get } = build({ nextCursor: "c1" });
      const html = await (
        await get("/admin/tasks?view=table&account=acme-b")
      ).text();
      const detail = hrefs(html).find((h) => h.startsWith("/admin/tasks/TB-1"));
      const from = new URL(detail ?? "", "http://x").searchParams.get("from");
      expect(new URL(from ?? "", "http://x").searchParams.get("account")).toBe(
        "acme-b",
      );
      const next = hrefs(html).find((h) => h.includes("cursor=c1"));
      expect(new URL(next ?? "", "http://x").searchParams.get("account")).toBe(
        "acme-b",
      );
    });

    it("board cards carry the selection on detail links", async () => {
      const { get } = build();
      const html = await (await get("/admin/tasks?account=acme-b")).text();
      const detail = hrefs(html).find((h) => h.startsWith("/admin/tasks/TB-1"));
      expect(detail).toBeDefined();
      expect(decodeURIComponent(detail ?? "")).toContain("account=acme-b");
    });

    it("quick-add keeps its explicit account choice", async () => {
      const { get } = build();
      const html = await (await get("/admin/tasks?account=acme-b")).text();
      expect(html).toContain('name="accountId" id="quick-add-account"');
      expect(html).toContain('<option value="">Auto (by repo)</option>');
    });
  });

  describe("PRs list", () => {
    it("all accounts: unscoped read, selector, Account column", async () => {
      const { get, prCalls } = build();
      const html = await (await get("/admin/prs")).text();
      expect(prCalls).toEqual([undefined]);
      expect(html).toContain('data-testid="account-selector"');
      expect(html).toContain(
        '<th style="text-align:left;padding:8px 12px;font-size:11px;font-weight:600;color:var(--vos-text-muted, #6b7280);border-bottom:1px solid var(--vos-border, #e5e7eb)">Account</th>',
      );
      expect(html).toContain(">Acme A</td>");
      expect(html).toContain(">Acme B</td>");
      expect(html).toContain("/admin/prs/pr-a");
      expect(html).toContain("/admin/prs/pr-b");
    });

    for (const [id, keep, drop] of [
      ["acme-a", "pr-a", "pr-b"],
      ["acme-b", "pr-b", "pr-a"],
    ] as const) {
      it(`account=${id}: scoped read, only that account's PRs`, async () => {
        const { get, prCalls } = build();
        const html = await (await get(`/admin/prs?account=${id}`)).text();
        expect(prCalls).toContain(id);
        expect(html).toContain(`/admin/prs/${keep}`);
        expect(html).not.toContain(`/admin/prs/${drop}`);
      });
    }

    it("tabs, pager, filter form and detail links carry the selection", async () => {
      const { get } = build({ nextCursor: "c1" });
      const html = await (
        await get("/admin/prs?account=acme-b&state=open")
      ).text();
      const acct = (h: string | undefined) =>
        new URL(h ?? "", "http://x").searchParams.get("account");
      for (const h of [
        hrefs(html).find(
          (x) => x.startsWith("/admin/prs?") && x.includes("state=merged"),
        ),
        hrefs(html).find((x) => x.includes("blocked=true")),
        hrefs(html).find((x) => x.includes("cursor=c1")),
        hrefs(html).find((x) => x.startsWith("/admin/prs/pr-b")),
      ])
        expect([h, acct(h)]).toEqual([h, "acme-b"]);
      expect(html).toContain(
        '<input type="hidden" name="account" value="acme-b" />',
      );
    });

    it("keeps the selection on the PR detail back link", async () => {
      const { get } = build();
      const html = await (await get("/admin/prs/pr-b?account=acme-b")).text();
      expect(html).toContain('href="/admin/prs?account=acme-b"');
      const plain = await (await get("/admin/prs/pr-b")).text();
      expect(plain).toContain('href="/admin/prs"');
      const all = await (await get("/admin/prs/pr-b?account=all")).text();
      expect(all).toContain('href="/admin/prs"');
    });

    it("rejects an unknown account with 400", async () => {
      expect((await build().get("/admin/prs?account=nope")).status).toBe(400);
    });
  });

  describe("owner and member views are unchanged", () => {
    for (const [label, who] of [
      ["owner", () => ownerCookie],
      ["member", () => memberCookie],
    ] as const) {
      it(`${label}: no selector, Account column or account param`, async () => {
        const { get } = build({ nextCursor: "c1" });
        for (const path of [
          "/admin/tasks?view=table",
          "/admin/tasks",
          "/admin/prs",
        ]) {
          const res = await get(path, who());
          expect(res.status).toBe(200);
          const html = await res.text();
          expect(html).not.toContain('data-testid="account-selector"');
          expect(html).not.toContain("col-account");
          expect(html).not.toContain("account=");
        }
      });

      it(`${label}: another account is a 403`, async () => {
        const { get } = build();
        expect((await get("/admin/prs?account=acme-b", who())).status).toBe(
          403,
        );
        expect((await get("/admin/tasks?account=acme-b", who())).status).toBe(
          403,
        );
      });
    }

    it("PRs page without admin opts renders byte-for-byte as before", () => {
      const base = renderPrsPage(
        PRS,
        {},
        false,
        "u",
        {},
        undefined,
        "UTC",
        undefined,
        {},
        new Date(0),
      );
      const withEmptyOpts = renderPrsPage(
        PRS,
        {},
        false,
        "u",
        {},
        undefined,
        "UTC",
        undefined,
        {},
        new Date(0),
        {
          accountSelectorHtml: "",
          selectedAccountId: null,
        },
      );
      expect(withEmptyOpts).toBe(base);
    });
  });
});
