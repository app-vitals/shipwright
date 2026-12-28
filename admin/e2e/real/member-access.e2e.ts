/**
 * admin/e2e/real/member-access.e2e.ts
 *
 * Member access on the shipwright pages (admin-e2e-tests-2.2), against the
 * real admin app and task store. Visibility follows the repos of the member's
 * agents; a session is visible through its tasks' repos. Each area checks both
 * what the member sees (default views and filters, including owner=all) and
 * what a direct URL or write request refuses (403/404, nothing changed).
 * Runs in both CI passes: self-serve off (production) and on, where a member
 * stays limited to their agents' repos.
 */

import { expect, type Page, test } from "@playwright/test";
import {
  ACCOUNT_A,
  ACCOUNT_B,
  ADMIN_URL,
  QUEUE_TITLES,
  TASK_STORE_ADMIN_TOKEN,
  TITLES,
  taskStoreUrlFor,
  USERS,
} from "./config.ts";
import { signIn } from "./cookies.ts";

const OUTSIDE_IDS = {
  task: "e2e-task-outside",
  otherTask: "e2e-task-other",
  pr: "e2e-pr-outside",
  otherPr: "e2e-pr-other",
  session: "e2e-session-outside",
  otherSession: "e2e-session-other",
};

const REFUSED = [403, 404];

/** Admin enforces a same-origin check on console writes; Playwright's request context sends neither Origin nor Sec-Fetch-Site. */
const SAME_ORIGIN = { Origin: ADMIN_URL };

/** Seeded agent ids (seed.ts): the member belongs to A1; A2 is in the same account. */
const AGENTS = {
  a1: { id: "e2e-agent-a1" },
  a2: { id: "e2e-agent-a2" },
};

/** Text of every list view the member can open, with the filters worth trying. */
const LIST_URLS = [
  "/admin/tasks",
  "/admin/tasks?owner=all",
  "/admin/tasks?owner=all&status=pending",
  "/admin/prs",
  "/admin/prs?owner=all",
  "/admin/sessions",
  "/admin/sessions?owner=all",
  "/admin/queue-activity",
];

async function bodyText(page: Page, url: string): Promise<string> {
  const res = await page.goto(url);
  expect(res?.status(), url).toBe(200);
  return page.locator("body").innerText();
}

async function storedTask(
  id: string,
  accountId: string,
): Promise<{ status: string }> {
  const res = await fetch(taskStoreUrlFor(`/tasks/${id}`, accountId), {
    headers: { Authorization: `Bearer ${TASK_STORE_ADMIN_TOKEN}` },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { status: string };
}

test.describe("member with a repo-scoped agent", () => {
  test.beforeEach(async ({ context }) => {
    await signIn(context, USERS.member);
  });

  test("Tasks, PRs, Sessions and Queue show only the member's repos", async ({
    page,
  }) => {
    for (const url of LIST_URLS) {
      const text = await bodyText(page, url);
      expect(text, url).not.toContain(TITLES.taskOutsideMemberRepo);
      expect(text, url).not.toContain(TITLES.taskOtherAccount);
      if (url.startsWith("/admin/prs")) {
        expect(text, url).not.toContain("#102");
        expect(text, url).not.toContain("#103");
      }
      expect(text, url).not.toContain("E2E session outside");
      expect(text, url).not.toContain("E2E session other");
      expect(text, url).not.toContain("e2e-org/beta");
      expect(text, url).not.toContain("e2e-org/gamma");
    }
    expect(await bodyText(page, "/admin/tasks?owner=all")).toContain(
      TITLES.taskInMemberRepo,
    );
    expect(await bodyText(page, "/admin/prs")).toContain("#101");
    expect(await bodyText(page, "/admin/sessions")).toContain(
      "E2E session member",
    );
  });

  test("the Follow concept is gone: no button, and follow routes and API 404", async ({
    context,
    page,
  }) => {
    await page.goto(`${ADMIN_URL}/admin/sessions`);
    expect(await page.content()).not.toContain("session-follow-btn");
    for (const action of ["follow", "unfollow"]) {
      const res = await context.request.post(
        `${ADMIN_URL}/admin/sessions/${OUTSIDE_IDS.session}/${action}`,
        { headers: SAME_ORIGIN, maxRedirects: 0 },
      );
      expect(res.status(), action).toBe(404);
    }
    const api = await context.request.get(`${ADMIN_URL}/session-follows`, {
      maxRedirects: 0,
    });
    expect(api.status()).toBe(404);
  });

  test("Queue & Activity shows only the member's agents' queue items", async ({
    page,
  }) => {
    const text = await bodyText(page, "/admin/queue-activity");
    expect(text).toContain(QUEUE_TITLES.memberRepo);
    expect(text).not.toContain(QUEUE_TITLES.accountAOnly);
    expect(text).not.toContain(QUEUE_TITLES.otherAccount);
    const own = await bodyText(
      page,
      "/admin/agents/e2e-agent-a1/queue-activity",
    );
    expect(own).toContain(QUEUE_TITLES.memberRepo);
  });

  test("direct URLs outside the member's repos are refused", async ({
    context,
  }) => {
    const urls = [
      `/admin/tasks/${OUTSIDE_IDS.task}`,
      `/admin/tasks/${OUTSIDE_IDS.otherTask}`,
      `/admin/prs/${OUTSIDE_IDS.pr}`,
      `/admin/prs/${OUTSIDE_IDS.otherPr}`,
      `/admin/sessions/${OUTSIDE_IDS.session}`,
      `/admin/sessions/${OUTSIDE_IDS.otherSession}`,
      "/admin/agents/e2e-agent-a2/queue-activity",
      "/admin/agents/e2e-agent-b1/queue-activity",
    ];
    for (const url of urls) {
      const res = await context.request.get(`${ADMIN_URL}${url}`, {
        maxRedirects: 0,
      });
      expect(REFUSED, url).toContain(res.status());
    }
  });

  test("writes against items outside the member's repos are refused and change nothing", async ({
    context,
  }) => {
    const writes = [
      `/admin/tasks/${OUTSIDE_IDS.task}/promote`,
      `/admin/tasks/${OUTSIDE_IDS.task}/release`,
      `/admin/tasks/${OUTSIDE_IDS.otherTask}/promote`,
      `/admin/sessions/${OUTSIDE_IDS.session}/archive`,
      `/admin/sessions/${OUTSIDE_IDS.session}/rename`,
      `/admin/sessions/${OUTSIDE_IDS.session}/assign-to-me`,
      `/admin/sessions/${OUTSIDE_IDS.otherSession}/archive`,
    ];
    for (const url of writes) {
      const res = await context.request.post(`${ADMIN_URL}${url}`, {
        form: { title: "hijacked" },
        headers: SAME_ORIGIN,
        maxRedirects: 0,
      });
      expect(REFUSED, url).toContain(res.status());
    }
    expect((await storedTask(OUTSIDE_IDS.task, ACCOUNT_A)).status).toBe(
      "pending",
    );
    expect((await storedTask(OUTSIDE_IDS.otherTask, ACCOUNT_B)).status).toBe(
      "pending",
    );
    // All accounts on purpose: a hijack must not show up in any of them.
    const sessions = await fetch(
      taskStoreUrlFor("/sessions?state=all&limit=100", "all"),
      { headers: { Authorization: `Bearer ${TASK_STORE_ADMIN_TOKEN}` } },
    );
    const body = JSON.stringify(await sessions.json());
    expect(body).not.toContain("hijacked");
  });

  test("a member can set phase methodology on their own agent but not on another agent", async ({
    context,
  }) => {
    const post = (agentId: string, subagentType: string) =>
      context.request.post(
        `${ADMIN_URL}/admin/agents/${agentId}/phase-methodology/review`,
        { form: { subagentType }, headers: SAME_ORIGIN, maxRedirects: 0 },
      );
    const own = await post(AGENTS.a1.id, "shipwright:code-reviewer");
    expect(own.status()).toBe(302);
    const cleared = await post(AGENTS.a1.id, "");
    expect(cleared.status()).toBe(302);
    const other = await post(AGENTS.a2.id, "shipwright:code-reviewer");
    expect(other.status()).toBe(403);
  });

  test("Settings shows only Preferences, and the removed Notifications page is gone", async ({
    page,
    context,
  }) => {
    await page.goto("/admin/settings/preferences");
    const nav = page.locator("nav, aside").filter({ hasText: "Preferences" });
    await expect(nav.first()).toBeVisible();
    await expect(page.getByRole("link", { name: "Notifications" })).toHaveCount(
      0,
    );
    for (const label of [
      "System crons",
      "Users",
      "Tokens",
      "Templates",
      "Registries",
      "Images",
      "Allowed services",
      "GitHub Enterprise",
      "Audit events",
    ]) {
      await expect(page.getByRole("link", { name: label })).toHaveCount(0);
    }

    const gone = await context.request.get(
      `${ADMIN_URL}/admin/settings/notifications`,
      { maxRedirects: 0 },
    );
    expect(gone.status()).toBe(404);

    for (const url of [
      "/admin/settings/system-crons",
      "/admin/settings/users",
      "/admin/settings/tokens",
      "/admin/settings/templates",
      "/admin/settings/github-enterprise",
      "/admin/settings/slack-config-token",
      "/admin/accounts",
    ]) {
      const res = await context.request.get(`${ADMIN_URL}${url}`, {
        maxRedirects: 0,
      });
      expect(REFUSED, url).toContain(res.status());
    }
  });
});

test.describe("member whose agents have no repos", () => {
  test("sees no items on any list", async ({ context, page }) => {
    await signIn(context, USERS.memberNoRepos);
    for (const url of LIST_URLS) {
      const text = await bodyText(page, url);
      for (const t of [
        TITLES.taskInMemberRepo,
        TITLES.taskOutsideMemberRepo,
        TITLES.taskOtherAccount,
        "#10",
        "E2E session",
      ]) {
        expect(text, url).not.toContain(t);
      }
    }
    const res = await context.request.get(
      `${ADMIN_URL}/admin/tasks/e2e-task-member`,
      { maxRedirects: 0 },
    );
    expect(REFUSED).toContain(res.status());
  });
});
