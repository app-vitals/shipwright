/**
 * account-consistency-2.5 — the shared account selector on the merged and
 * per-agent Queue & Activity pages: admins narrow the agents (and so the
 * queue snapshots and cron runs) to one account; owners and members stay
 * pinned to their own account with no selector.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { makeSessionCookie } from "@app-vitals/agent-admin/admin-ui.fixtures";
import type { CallerScopeResolver } from "@app-vitals/agent-admin/caller-scope";
import {
  createCodingTestApp,
  makeCodingMockDeps,
} from "./admin-ui-coding.fixtures.ts";

const ACCOUNTS = [
  { id: "acme-a", name: "Acme A" },
  { id: "acme-b", name: "Acme B" },
];

const OWNER = "owner@example.com";
const MEMBER = "member@example.com";

const NOW = new Date("2024-01-01");
const agent = (id: string, name: string, accountId: string) => ({
  id,
  name,
  slackId: null,
  selfHosted: false,
  specialty: "coding",
  accountId,
  repos: [],
  createdAt: NOW,
  updatedAt: NOW,
});
const AGENTS = [
  agent("agt-a", "Alpha Agent", "acme-a"),
  agent("agt-b", "Bravo Agent", "acme-b"),
];

const resolver: CallerScopeResolver = async (email, isAdmin) => {
  if (isAdmin) return { kind: "all" };
  return {
    kind: "scoped",
    accountId: "acme-a",
    agentIds: ["agt-a"],
    role: email === OWNER ? "owner" : "member",
  };
};

const run = (id: string, agentId: string) => ({
  id,
  agentId,
  cronId: `cron-${agentId}`,
  cron: {
    id: `cron-${agentId}`,
    name: `loop-${agentId}`,
    schedule: "* * * * *",
  },
  startedAt: NOW,
  finishedAt: NOW,
  skipped: false,
  skipReason: null,
  outcome: "success",
  error: null,
  sessionId: null,
});

describe("Queue & Activity account filter (account-consistency-2.5)", () => {
  let cookie: string;
  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  const app = createCodingTestApp(
    makeCodingMockDeps({
      listAccounts: async () => ACCOUNTS,
      callerScopeResolver: resolver,
      agentService: {
        listAll: async () => AGENTS,
        listByIds: async (ids: string[]) =>
          AGENTS.filter((a) => ids.includes(a.id)),
        getDetail: async (id: string) =>
          AGENTS.find((a) => a.id === id) ?? null,
      } as never,
      agentWorkQueueService: {
        get: async () => null,
        getMany: async (ids: string[]) =>
          ids.map((agentId) => ({
            agentId,
            computedAt: NOW,
            items: [
              {
                type: "task",
                id: `task-of-${agentId}`,
                phase: "dev-task",
                age: NOW.toISOString(),
              },
            ],
          })),
      } as never,
      agentCronRunService: {
        listForAgent: async () => ({
          items: [],
          total: 0,
          limit: 20,
          offset: 0,
        }),
        listAcrossAgents: async (ids: string[]) => ({
          items: ids.map((id) => run(`run-${id}`, id)),
          total: ids.length,
          limit: 20,
          offset: 0,
        }),
      } as never,
    }),
  );

  const build = () => (path: string) =>
    app.request(path, { headers: { Cookie: `admin_session=${cookie}` } });

  async function asUser(email: string, path: string) {
    const c = await makeSessionCookie(undefined, `sub-${email}`, email, false);
    return app.request(path, { headers: { Cookie: `admin_session=${c}` } });
  }

  describe("merged /admin/queue-activity", () => {
    it("admin default shows every account's agents with the selector", async () => {
      const html = await (await build()("/admin/queue-activity")).text();
      expect(html).toContain('data-testid="account-selector"');
      expect(html).toContain("task-of-agt-a");
      expect(html).toContain("task-of-agt-b");
      expect(html).toContain("loop-agt-a");
      expect(html).toContain("loop-agt-b");
    });

    it("admin ?account=all matches the default", async () => {
      const html = await (
        await build()("/admin/queue-activity?account=all")
      ).text();
      expect(html).toContain("task-of-agt-a");
      expect(html).toContain("task-of-agt-b");
    });

    for (const [account, keep, drop] of [
      ["acme-a", "agt-a", "agt-b"],
      ["acme-b", "agt-b", "agt-a"],
    ] as const) {
      it(`admin ?account=${account} lists only that account's agents`, async () => {
        const html = await (
          await build()(`/admin/queue-activity?account=${account}`)
        ).text();
        expect(html).toContain(`task-of-${keep}`);
        expect(html).not.toContain(`task-of-${drop}`);
        expect(html).toContain(`loop-${keep}`);
        expect(html).not.toContain(`loop-${drop}`);
        expect(html).toContain(`<option value="${account}" selected>`);
        // The agent switcher is scoped too, and carries the account along.
        expect(html).not.toContain(`value="${drop}"`);
        expect(html).toContain(`name="account" value="${account}"`);
      });
    }

    it("rejects an unknown account with 400", async () => {
      expect((await build()("/admin/queue-activity?account=nope")).status).toBe(
        400,
      );
    });

    it("owner sees their own account only, no selector", async () => {
      const res = await asUser(OWNER, "/admin/queue-activity");
      const html = await res.text();
      expect(res.status).toBe(200);
      expect(html).not.toContain('data-testid="account-selector"');
      expect(html).toContain("task-of-agt-a");
      expect(html).not.toContain("task-of-agt-b");
    });

    it("member output is unchanged and another account is a 403", async () => {
      const res = await asUser(MEMBER, "/admin/queue-activity");
      const html = await res.text();
      expect(res.status).toBe(200);
      expect(html).not.toContain('data-testid="account-selector"');
      expect(html).toContain("task-of-agt-a");
      expect(html).not.toContain("task-of-agt-b");
      expect(
        (await asUser(MEMBER, "/admin/queue-activity?account=acme-b")).status,
      ).toBe(403);
    });
  });

  describe("per-agent /admin/agents/:id/queue-activity", () => {
    it("admin sees the selector; account scope narrows the agent switcher", async () => {
      const html = await (
        await build()("/admin/agents/agt-a/queue-activity?account=acme-a")
      ).text();
      expect(html).toContain('data-testid="account-selector"');
      expect(html).toContain('<option value="acme-a" selected>');
      expect(html).toContain('<option value="agt-a" selected>');
      expect(html).not.toContain('<option value="agt-b"');
    });

    it("admin without ?account= keeps every agent in the switcher", async () => {
      const html = await (
        await build()("/admin/agents/agt-a/queue-activity")
      ).text();
      expect(html).toContain('<option value="agt-b"');
    });

    it("admin gets 404 for an agent outside the selected account", async () => {
      expect(
        (await build()("/admin/agents/agt-a/queue-activity?account=acme-b"))
          .status,
      ).toBe(404);
    });

    it("owner and member see no selector and cannot pick another account", async () => {
      for (const email of [OWNER, MEMBER]) {
        const res = await asUser(email, "/admin/agents/agt-a/queue-activity");
        expect(res.status).toBe(200);
        expect(await res.text()).not.toContain(
          'data-testid="account-selector"',
        );
        expect(
          (
            await asUser(
              email,
              "/admin/agents/agt-a/queue-activity?account=acme-b",
            )
          ).status,
        ).toBe(403);
      }
    });
  });
});
