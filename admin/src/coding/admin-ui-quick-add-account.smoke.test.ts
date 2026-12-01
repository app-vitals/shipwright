/**
 * admin/src/coding/admin-ui-quick-add-account.smoke.test.ts
 *
 * multi-account-3.2 — the quick-add create flow lets an admin choose the
 * account: an Account select (only with several accounts, admins only) whose
 * value is forwarded as `?accountId=`, "Auto" leaving the choice to the
 * task-store's lookup by repo, and a task-store "choose an account" answer
 * shown as a clear error instead of the generic failure.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { makeSessionCookie } from "@app-vitals/agent-admin/admin-ui.fixtures";
import {
  createCodingTestApp,
  makeCodingMockDeps,
} from "./admin-ui-coding.fixtures.ts";
import { TASK_ACTION_MESSAGES } from "./admin-ui-work-item-pages.ts";
import { AccountChoiceRequiredError } from "./task-store-fetchers.ts";

const TWO_ACCOUNTS = [
  { id: "acme-a", name: "Acme A" },
  { id: "acme-b", name: "Acme B" },
];

const emptyList = async () => ({ tasks: [], total: 0, limit: 50 });

describe("admin UI quick-add — account choice (multi-account-3.2)", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  const get = (app: ReturnType<typeof createCodingTestApp>, path: string) =>
    app.request(path, { headers: { Cookie: `admin_session=${cookie}` } });

  const post = (
    app: ReturnType<typeof createCodingTestApp>,
    fields: Record<string, string>,
  ) =>
    app.request("/admin/tasks/quick-add", {
      method: "POST",
      headers: {
        Cookie: `admin_session=${cookie}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields).toString(),
    });

  it("shows an Account select listing every account plus Auto when there are several", async () => {
    const app = createCodingTestApp(
      makeCodingMockDeps({
        fetchTaskStoreTasks: emptyList,
        listAccounts: async () => TWO_ACCOUNTS,
      }),
    );
    for (const path of ["/admin/tasks", "/admin/tasks?view=table"]) {
      const html = await (await get(app, path)).text();
      expect(html).toContain('name="accountId"');
      expect(html).toContain('<option value="">Auto (by repo)</option>');
      expect(html).toContain('<option value="acme-a">Acme A</option>');
      expect(html).toContain('<option value="acme-b">Acme B</option>');
    }
  });

  it("shows no Account select with one account or none", async () => {
    for (const accounts of [[], [{ id: "acme-a", name: "Acme A" }]]) {
      const app = createCodingTestApp(
        makeCodingMockDeps({
          fetchTaskStoreTasks: emptyList,
          listAccounts: async () => accounts,
        }),
      );
      const html = await (await get(app, "/admin/tasks")).text();
      expect(html).toContain("data-quick-add");
      expect(html).not.toContain('name="accountId"');
    }
  });

  it("forwards the chosen account to the create as ?accountId=", async () => {
    const calls: { body: Record<string, unknown>; accountId?: string }[] = [];
    const app = createCodingTestApp(
      makeCodingMockDeps({
        listAccounts: async () => TWO_ACCOUNTS,
        createTask: async (body, accountId) => {
          calls.push({ body, accountId });
          return { id: "new-1" };
        },
      }),
    );
    const res = await post(app, {
      title: "Add a thing",
      kind: "initiative",
      repo: "org/repo-a",
      accountId: "acme-b",
    });
    expect(res.headers.get("Location")).toBe(
      "/admin/tasks?success=task_created",
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.accountId).toBe("acme-b");
    expect(calls[0]?.body).not.toHaveProperty("accountId");
  });

  it("Auto leaves the account to the task-store (no ?accountId=)", async () => {
    const accounts: (string | undefined)[] = [];
    const app = createCodingTestApp(
      makeCodingMockDeps({
        listAccounts: async () => TWO_ACCOUNTS,
        createTask: async (_body, accountId) => {
          accounts.push(accountId);
          return { id: "new-1" };
        },
      }),
    );
    await post(app, {
      title: "Add a thing",
      kind: "idea",
      accountId: "",
    });
    expect(accounts).toEqual([undefined]);
  });

  it("an unknown account is rejected without calling the store", async () => {
    let calls = 0;
    const app = createCodingTestApp(
      makeCodingMockDeps({
        listAccounts: async () => TWO_ACCOUNTS,
        createTask: async () => {
          calls++;
          return {};
        },
      }),
    );
    const res = await post(app, {
      title: "x",
      kind: "idea",
      accountId: "acme-z",
    });
    expect(res.headers.get("Location")).toBe(
      "/admin/tasks?error=quick_add_invalid",
    );
    expect(calls).toBe(0);
  });

  it("a task-store 'choose an account' answer redirects with a clear error", async () => {
    const app = createCodingTestApp(
      makeCodingMockDeps({
        listAccounts: async () => TWO_ACCOUNTS,
        createTask: async () => {
          throw new AccountChoiceRequiredError(
            "repos resolve to more than one account",
            ["acme-a", "acme-b"],
          );
        },
      }),
    );
    const res = await post(app, {
      title: "x",
      kind: "initiative",
      repo: "org/repo-shared",
    });
    expect(res.headers.get("Location")).toBe(
      "/admin/tasks?error=quick_add_choose_account",
    );
    expect(TASK_ACTION_MESSAGES.quick_add_choose_account).toContain("Account");
    const page = await (
      await get(
        createCodingTestApp(
          makeCodingMockDeps({ fetchTaskStoreTasks: emptyList }),
        ),
        "/admin/tasks?error=quick_add_choose_account",
      )
    ).text();
    expect(page).toContain("Choose an account");
  });
});
