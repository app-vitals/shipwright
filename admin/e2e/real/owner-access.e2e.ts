/**
 * admin/e2e/real/owner-access.e2e.ts
 *
 * Account-owner access on the shipwright pages (admin-e2e-tests-2.3), against
 * the real admin app and task store. With self-serve on, an owner sees their
 * account's items across all its agents (repos alpha and beta, including
 * agent A2 the member is not on) and nothing from the other account (gamma).
 * Lists and direct URLs are both checked. Account ownership is a self-serve
 * concept, so this spec is for the on pass.
 */

import { expect, test } from "@playwright/test";
import {
  ADMIN_URL,
  QUEUE_TITLES,
  selfServeFromEnv,
  TASK_STORE_ADMIN_TOKEN,
  TASK_STORE_URL,
  TITLES,
  USERS,
} from "./config.ts";
import { signIn } from "./cookies.ts";
import { bodyText, REFUSED } from "./helpers.ts";

test.skip(
  selfServeFromEnv() !== "enabled",
  "account owners are scoped by account only with self-serve on",
);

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
      maxRedirects: 0,
    });
    expect(REFUSED, url).toContain(res.status());
  }
  const task = await fetch(`${TASK_STORE_URL}/tasks/e2e-task-other`, {
    headers: { Authorization: `Bearer ${TASK_STORE_ADMIN_TOKEN}` },
  });
  expect(((await task.json()) as { status: string }).status).toBe("pending");
  const sessions = await fetch(
    `${TASK_STORE_URL}/sessions?state=all&limit=100`,
    { headers: { Authorization: `Bearer ${TASK_STORE_ADMIN_TOKEN}` } },
  );
  expect(JSON.stringify(await sessions.json())).not.toContain("hijacked");
});

test("Settings shows the owner's items and refuses the platform-admin ones", async ({
  context,
}) => {
  for (const url of [
    "/admin/settings/notifications",
    "/admin/settings/templates",
    "/admin/settings/slack-config-token",
    "/admin/account",
  ]) {
    const res = await context.request.get(`${ADMIN_URL}${url}`, {
      maxRedirects: 0,
    });
    expect(res.status(), url).toBe(200);
  }
  for (const url of [
    "/admin/settings/system-crons",
    "/admin/settings/github-enterprise",
    "/admin/accounts",
  ]) {
    const res = await context.request.get(`${ADMIN_URL}${url}`, {
      maxRedirects: 0,
    });
    expect(REFUSED, url).toContain(res.status());
  }
});
