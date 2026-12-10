/**
 * Composed-surface check for the navbar account selector: with the coding
 * extension's `accountCookieName` set, the persisted selection scopes every
 * platform page that is account-aware (Agents, Chat, Audit events, Accounts,
 * Templates, GitHub Enterprise), and an explicit param overrides it.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { makeSessionCookie } from "@app-vitals/agent-admin/admin-ui.fixtures";
import { ACCOUNT_COOKIE } from "./account-selector.ts";
import {
  createCodingTestApp,
  makeCodingMockDeps,
} from "./admin-ui-coding.fixtures.ts";
import { codingAdminExtension } from "./coding-admin-extension.ts";

const ACCOUNTS = [
  { id: "acct-one", name: "Account One" },
  { id: "acct-two", name: "Account Two" },
].map((a) => ({
  ...a,
  status: "active",
  memberCount: 1,
  agentCount: 1,
  maxAgents: 3,
  trialExpiresAt: null,
  createdAt: new Date("2024-01-01"),
}));
const AGENTS = [
  { id: "agent-one", name: "Alpha Agent", accountId: "acct-one" },
  { id: "agent-two", name: "Bravo Agent", accountId: "acct-two" },
];

let session: string;
beforeAll(async () => {
  session = await makeSessionCookie();
});

function build() {
  const base = makeCodingMockDeps();
  const auditCalls: (string | undefined)[] = [];
  const gheCalls: string[] = [];
  const full = AGENTS.map((a) => ({
    ...a,
    slackId: null,
    createdAt: new Date("2024-01-01"),
  }));
  const app = createCodingTestApp({
    ...base,
    accountCookieName: ACCOUNT_COOKIE,
    accountServices: {
      accounts: {
        getByMemberEmail: async () => null,
        listWithCounts: async () => ACCOUNTS,
        getWithCounts: async (id: string) =>
          ACCOUNTS.find((a) => a.id === id) ?? null,
      },
      members: {
        getByEmail: async () => null,
        listByAccount: async () => [],
      },
    },
    agentService: {
      ...base.agentService,
      listAll: async () => full,
      listByIds: async () => full,
      listOptions: async () => AGENTS,
    },
    auditEvents: {
      list: async (opts?: { accountId?: string }) => {
        auditCalls.push(opts?.accountId);
        return { events: [], nextCursor: null };
      },
    },
    templateService: { list: async () => [] },
    specialtyRegistry: { listTypes: () => [] },
    prisma: {},
    githubEnterpriseApi: async (path: string) => {
      gheCalls.push(path);
      return new Response(
        JSON.stringify({ configured: false, installer: null, lookup: null }),
        { headers: { "Content-Type": "application/json" } },
      );
    },
  } as never);
  const get = async (path: string, cookie?: string) => {
    const res = await app.request(path, {
      headers: {
        Cookie: `admin_session=${session}${cookie ? `; ${ACCOUNT_COOKIE}=${cookie}` : ""}`,
      },
    });
    expect(res.status).toBe(200);
    return res.text();
  };
  return { get, auditCalls, gheCalls };
}

const hidden = (id: string) =>
  `<input type="hidden" name="accountId" value="${id}" />`;

describe("navbar account selection scopes the composed platform pages", () => {
  it("the coding extension names the shared account cookie", () => {
    const services = codingAdminExtension.services as (ctx: never) => {
      ui: { accountCookieName?: string };
    };
    const { ui } = services({ prisma: {}, env: {} } as never);
    expect(ui.accountCookieName).toBe(ACCOUNT_COOKIE);
  });

  it.each(["/admin/agents", "/admin/chat"])(
    "%s follows the cookie",
    async (path) => {
      const { get } = build();
      const html = await get(path, "acct-two");
      expect(html).toContain("Bravo Agent");
      expect(html).not.toContain("Alpha Agent");
    },
  );

  it.each(["/admin/agents", "/admin/chat"])(
    "%s: an explicit param overrides the cookie",
    async (path) => {
      const { get } = build();
      const html = await get(`${path}?account=acct-one`, "acct-two");
      expect(html).toContain("Alpha Agent");
      expect(html).not.toContain("Bravo Agent");
    },
  );

  it("audit events follow the cookie; an explicit accountId overrides it", async () => {
    const { get, auditCalls } = build();
    await get("/admin/audit-events", "acct-two");
    await get("/admin/audit-events?accountId=acct-one", "acct-two");
    expect(auditCalls).toEqual(["acct-two", "acct-one"]);
  });

  it("accounts marks the cookie account as selected", async () => {
    const { get } = build();
    const html = await get("/admin/accounts", "acct-two");
    const row = html.split("<tr").find((r) => r.includes("Account Two"));
    expect(row).toContain('aria-current="true"');
    expect(html.match(/aria-current="true"/g)).toHaveLength(1);
  });

  it("templates follow the cookie; an explicit accountId overrides it", async () => {
    const { get } = build();
    const base = "/admin/settings/templates";
    expect(await get(base, "acct-two")).toContain(hidden("acct-two"));
    const html = await get(`${base}?accountId=acct-one`, "acct-two");
    expect(html).toContain(hidden("acct-one"));
    expect(html).not.toContain(hidden("acct-two"));
  });

  it("GitHub Enterprise follows the cookie; an explicit accountId overrides it", async () => {
    const { get, gheCalls } = build();
    const base = "/admin/settings/github-enterprise";
    await get(base, "acct-two");
    await get(`${base}?accountId=acct-one`, "acct-two");
    expect(gheCalls[0]).toContain("accountId=acct-two");
    expect(gheCalls[1]).toContain("accountId=acct-one");
  });
});
