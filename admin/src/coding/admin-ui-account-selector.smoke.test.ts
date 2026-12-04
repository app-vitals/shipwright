/**
 * account-consistency-2.1 — the shared account selector on the Tasks page:
 * admins see it and can pick an account (forwarded to the task store as
 * `?accountId=`); unknown accounts are rejected with 400.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { makeSessionCookie } from "@app-vitals/agent-admin/admin-ui.fixtures";
import {
  createCodingTestApp,
  makeCodingMockDeps,
} from "./admin-ui-coding.fixtures.ts";

const ACCOUNTS = [
  { id: "acme-a", name: "Acme A" },
  { id: "acme-b", name: "Acme B" },
];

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
});
