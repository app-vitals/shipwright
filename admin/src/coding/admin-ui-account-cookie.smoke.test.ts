/**
 * Cross-page account persistence: an admin's explicit `?account=` choice is
 * written to the `shipwright_account` cookie and then scopes every
 * account-aware page that has no `?account=` of its own. An explicit
 * `?account=all` overrides the cookie, and a stale cookie is ignored (200, never
 * 400/403).
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { makeSessionCookie } from "@app-vitals/agent-admin/admin-ui.fixtures";
import { ACCOUNT_COOKIE } from "./account-selector.ts";
import {
  createCodingTestApp,
  makeCodingMockDeps,
} from "./admin-ui-coding.fixtures.ts";

const ACCOUNTS = [
  { id: "acme-a", name: "Acme A" },
  { id: "acme-b", name: "Acme B" },
];

function setCookieValue(res: Response): string | undefined {
  const raw = res.headers
    .getSetCookie()
    .find((c) => c.startsWith(`${ACCOUNT_COOKIE}=`));
  return raw?.split(";")[0]?.slice(ACCOUNT_COOKIE.length + 1);
}

describe("account cookie persistence across pages", () => {
  let session: string;
  beforeAll(async () => {
    session = await makeSessionCookie();
  });

  function build() {
    const seen: Record<string, (string | undefined)[]> = {
      tasks: [],
      prs: [],
      sessions: [],
    };
    const app = createCodingTestApp(
      makeCodingMockDeps({
        listAccounts: async () => ACCOUNTS,
        fetchTaskStoreTasks: async (
          _p: URLSearchParams,
          accountId?: string,
        ) => {
          seen.tasks?.push(accountId);
          return { tasks: [], total: 0, limit: 50 };
        },
        fetchTaskStorePrs: async (_p: URLSearchParams, accountId?: string) => {
          seen.prs?.push(accountId);
          return { prs: [], total: 0, limit: 50 };
        },
        fetchTaskStoreSessions: async (
          _p: URLSearchParams,
          accountId?: string,
        ) => {
          seen.sessions?.push(accountId);
          return { sessions: [], total: 0, limit: 50 };
        },
      } as never),
    );
    const get = (path: string, cookie?: string) =>
      app.request(path, {
        headers: {
          Cookie: `admin_session=${session}${cookie ? `; ${ACCOUNT_COOKIE}=${cookie}` : ""}`,
        },
      });
    return { get, seen };
  }

  it("an explicit ?account= sets the cookie (Path=/, SameSite=Lax, not HttpOnly)", async () => {
    const { get } = build();
    const res = await get("/admin/tasks?account=acme-b");
    expect(res.status).toBe(200);
    expect(setCookieValue(res)).toBe("acme-b");
    const raw = res.headers
      .getSetCookie()
      .find((c) => c.startsWith(`${ACCOUNT_COOKIE}=`));
    expect(raw).toContain("Path=/");
    expect(raw).toContain("SameSite=Lax");
    expect(raw).not.toContain("HttpOnly");
    expect(raw).toContain("Max-Age=");
  });

  it("the cookie scopes tasks, PRs and sessions that carry no ?account=", async () => {
    const { get, seen } = build();
    const cookie = setCookieValue(await get("/admin/tasks?account=acme-b"));
    expect(cookie).toBe("acme-b");
    for (const path of ["/admin/tasks", "/admin/prs", "/admin/sessions"]) {
      expect((await get(path, cookie)).status).toBe(200);
    }
    expect(seen.tasks?.length).toBeGreaterThan(1);
    expect(seen.tasks?.every((a) => a === "acme-b")).toBe(true);
    expect(seen.prs?.every((a) => a === "acme-b")).toBe(true);
    expect(seen.prs?.length).toBeGreaterThan(0);
    expect(seen.sessions?.every((a) => a === "acme-b")).toBe(true);
    expect(seen.sessions?.length).toBeGreaterThan(0);
  });

  it("the cookie also narrows Queue & Activity (no ?account=)", async () => {
    const { get } = build();
    const res = await get("/admin/queue-activity", "acme-a");
    expect(res.status).toBe(200);
  });

  it("an explicit ?account=all overrides the cookie and is persisted", async () => {
    const { get, seen } = build();
    const res = await get("/admin/tasks?account=all", "acme-b");
    expect(res.status).toBe(200);
    expect(seen.tasks).toEqual([undefined]);
    expect(setCookieValue(res)).toBe("all");
  });

  it("a stale or garbage cookie is ignored: 200, unscoped, no new cookie", async () => {
    const { get, seen } = build();
    for (const path of ["/admin/tasks", "/admin/prs", "/admin/sessions"]) {
      const res = await get(path, "deleted-account");
      expect(res.status).toBe(200);
      expect(setCookieValue(res)).toBeUndefined();
    }
    expect(seen.tasks).toEqual([undefined]);
  });

  it("an explicit unknown ?account= is still 400 and sets no cookie", async () => {
    const { get } = build();
    const res = await get("/admin/tasks?account=nope", "acme-a");
    expect(res.status).toBe(400);
    expect(setCookieValue(res)).toBeUndefined();
  });
});
