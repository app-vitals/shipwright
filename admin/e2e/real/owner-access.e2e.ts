/**
 * admin/e2e/real/owner-access.e2e.ts
 *
 * Account-owner access on the shipwright pages (admin-e2e-tests-2.3), against
 * the real admin app and task store. An owner sees their account's items
 * across all its agents (repos alpha and beta, including agent A2 the member
 * is not on) and nothing from the other account (gamma), with the self-serve
 * setting off and on alike. Lists and direct URLs are both checked.
 */

import { expect, test } from "@playwright/test";
import {
  ACCOUNT_B,
  ADMIN_URL,
  QUEUE_TITLES,
  TASK_STORE_ADMIN_TOKEN,
  TITLES,
  taskStoreUrlFor,
  USERS,
} from "./config.ts";
import { signIn } from "./cookies.ts";
import { bodyText, REFUSED } from "./helpers.ts";

const LIST_URLS = [
  "/admin/tasks",
  "/admin/tasks?owner=all",
  "/admin/prs",
  "/admin/prs?owner=all",
  "/admin/sessions",
  "/admin/sessions?owner=all",
  "/admin/queue-activity",
];

test.beforeEach(async ({ context }) => {
  await signIn(context, USERS.owner);
});

test("lists show the account's items across all its agents and none from the other account", async ({
  page,
}) => {
  for (const url of LIST_URLS) {
    const text = await bodyText(page, url);
    expect(text, url).not.toContain(TITLES.taskOtherAccount);
    expect(text, url).not.toContain("#103");
    expect(text, url).not.toContain("E2E session other");
    expect(text, url).not.toContain(QUEUE_TITLES.otherAccount);
    expect(text, url).not.toContain("e2e-org/gamma");
    expect(text, url).not.toContain("E2E Agent B1");
  }
  const tasks = await bodyText(page, "/admin/tasks?owner=all");
  expect(tasks).toContain(TITLES.taskInMemberRepo);
  expect(tasks).toContain(TITLES.taskOutsideMemberRepo);

  const prs = await bodyText(page, "/admin/prs?owner=all");
  expect(prs).toContain("#101");
  expect(prs).toContain("#102");

  const sessions = await bodyText(page, "/admin/sessions?owner=all");
  expect(sessions).toContain("E2E session member");
  expect(sessions).toContain("E2E session outside");

  const queue = await bodyText(page, "/admin/queue-activity");
  expect(queue).toContain(QUEUE_TITLES.memberRepo);
  expect(queue).toContain(QUEUE_TITLES.accountAOnly);
});

test("direct URLs inside the account load, other-account ones are refused", async ({
  context,
}) => {
  const own = [
    "/admin/tasks/e2e-task-member",
    "/admin/tasks/e2e-task-outside",
    "/admin/prs/e2e-pr-member",
    "/admin/prs/e2e-pr-outside",
    "/admin/sessions/e2e-session-member",
    "/admin/sessions/e2e-session-outside",
    "/admin/agents/e2e-agent-a1/queue-activity",
    "/admin/agents/e2e-agent-a2/queue-activity",
  ];
  for (const url of own) {
    const res = await context.request.get(`${ADMIN_URL}${url}`, {
      maxRedirects: 0,
    });
    expect(res.status(), url).toBe(200);
  }
  const other = [
    "/admin/tasks/e2e-task-other",
    "/admin/prs/e2e-pr-other",
    "/admin/sessions/e2e-session-other",
    "/admin/agents/e2e-agent-b1/queue-activity",
  ];
  for (const url of other) {
    const res = await context.request.get(`${ADMIN_URL}${url}`, {
      maxRedirects: 0,
    });
    expect(REFUSED, url).toContain(res.status());
  }
});

test("writes against other-account items are refused and change nothing", async ({
  context,
}) => {
  const writes = [
    "/admin/tasks/e2e-task-other/promote",
    "/admin/tasks/e2e-task-other/release",
    "/admin/sessions/e2e-session-other/archive",
    "/admin/sessions/e2e-session-other/rename",
  ];
  for (const url of writes) {
    const res = await context.request.post(`${ADMIN_URL}${url}`, {
      form: { title: "hijacked" },
      headers: { Origin: ADMIN_URL },
      maxRedirects: 0,
    });
    expect(REFUSED, url).toContain(res.status());
  }
  const task = await fetch(
    taskStoreUrlFor("/tasks/e2e-task-other", ACCOUNT_B),
    {
      headers: { Authorization: `Bearer ${TASK_STORE_ADMIN_TOKEN}` },
    },
  );
  expect(((await task.json()) as { status: string }).status).toBe("pending");
  // All accounts on purpose: a hijack must not show up in any of them.
  const sessions = await fetch(
    taskStoreUrlFor("/sessions?state=all&limit=100", "all"),
    { headers: { Authorization: `Bearer ${TASK_STORE_ADMIN_TOKEN}` } },
  );
  expect(JSON.stringify(await sessions.json())).not.toContain("hijacked");
});

test("Settings shows the owner's items (incl. GitHub Enterprise, 5.16.0+) and refuses the platform-admin ones", async ({
  context,
}) => {
  for (const url of [
    "/admin/settings/preferences",
    "/admin/settings/templates",
    "/admin/settings/slack-config-token",
    "/admin/account",
    "/admin/settings/system-crons",
    // Owners configure their own account's Apps since agent 5.16.0.
    "/admin/settings/github-enterprise",
  ]) {
    const res = await context.request.get(`${ADMIN_URL}${url}`, {
      maxRedirects: 0,
    });
    expect(res.status(), url).toBe(200);
  }
  for (const url of ["/admin/accounts"]) {
    const res = await context.request.get(`${ADMIN_URL}${url}`, {
      maxRedirects: 0,
    });
    expect(REFUSED, url).toContain(res.status());
  }
});
