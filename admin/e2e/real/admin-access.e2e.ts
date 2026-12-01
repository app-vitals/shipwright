/**
 * admin/e2e/real/admin-access.e2e.ts
 *
 * Platform admin access on the shipwright pages (admin-e2e-tests-2.3), against
 * the real admin app and task store. With self-serve off (production) the
 * admin sees tasks, PRs, sessions and queue items from both accounts and can
 * open every shipwright Settings item. Self-serve changes how account owners
 * are scoped, not the platform admin, so this spec is for the off pass.
 */

import { expect, test } from "@playwright/test";
import {
  ADMIN_URL,
  QUEUE_TITLES,
  selfServeFromEnv,
  TITLES,
  USERS,
} from "./config.ts";
import { signIn } from "./cookies.ts";
import { bodyText } from "./helpers.ts";

test.skip(
  selfServeFromEnv() !== "off",
  "platform admin access is asserted in the self-serve-off pass (production setting)",
);

const ADMIN = { ...USERS.admin, isAdmin: true };

/**
 * Every settings page the shipwright admin registers with self-serve off
 * (platform + coding). There are no Users or Tokens pages. The Account(s)
 * pages are deliberately not listed: the pinned agent package registers them
 * only with self-serve on and the next version always, so asserting them either
 * way would break one side (TOLERANT(multi-account-3.4): list them once the new
 * version is pinned). The nav check below only requires the listed links, so
 * extra links are accepted.
 */
const SETTINGS_URLS = [
  "/admin/settings/system-crons",
  "/admin/settings/notifications",
  "/admin/settings/github-enterprise",
  "/admin/settings/slack-config-token",
  "/admin/settings/templates",
];

test.beforeEach(async ({ context }) => {
  await signIn(context, ADMIN);
});

test("Tasks, PRs and Sessions list items from both accounts", async ({
  page,
}) => {
  const tasks = await bodyText(page, "/admin/tasks?owner=all");
  for (const t of Object.values(TITLES)) expect(tasks).toContain(t);

  const prs = await bodyText(page, "/admin/prs?owner=all");
  for (const n of ["#101", "#102", "#103"]) expect(prs).toContain(n);

  const sessions = await bodyText(page, "/admin/sessions?owner=all");
  for (const k of ["member", "outside", "other"]) {
    expect(sessions).toContain(`E2E session ${k}`);
  }
});

test("Queue & Activity shows queue items from both accounts", async ({
  page,
}) => {
  const text = await bodyText(page, "/admin/queue-activity");
  for (const t of Object.values(QUEUE_TITLES)) expect(text).toContain(t);
});

test("direct URLs for items in every repo and account load", async ({
  context,
}) => {
  const urls = [
    "/admin/tasks/e2e-task-member",
    "/admin/tasks/e2e-task-outside",
    "/admin/tasks/e2e-task-other",
    "/admin/prs/e2e-pr-member",
    "/admin/prs/e2e-pr-outside",
    "/admin/prs/e2e-pr-other",
    "/admin/sessions/e2e-session-member",
    "/admin/sessions/e2e-session-outside",
    "/admin/sessions/e2e-session-other",
    "/admin/agents/e2e-agent-a1/queue-activity",
    "/admin/agents/e2e-agent-a2/queue-activity",
    "/admin/agents/e2e-agent-b1/queue-activity",
  ];
  for (const url of urls) {
    const res = await context.request.get(`${ADMIN_URL}${url}`, {
      maxRedirects: 0,
    });
    expect(res.status(), url).toBe(200);
  }
  // The other account's agent queue is reachable.
  const agentQueue = await context.request.get(
    `${ADMIN_URL}/admin/agents/e2e-agent-b1/queue-activity`,
  );
  expect(await agentQueue.text()).toContain(QUEUE_TITLES.otherAccount);
});

test("every shipwright Settings item loads", async ({ page }) => {
  for (const url of SETTINGS_URLS) {
    const res = await page.goto(url);
    expect(res?.status(), url).toBe(200);
  }
  // The nav lists the admin-only items.
  await page.goto("/admin/settings/system-crons");
  for (const label of [
    "System crons",
    "Notifications",
    "GitHub Enterprise",
    "Slack config token",
    "Templates",
  ]) {
    await expect(
      page.getByRole("link", { name: label }).first(),
      label,
    ).toBeVisible();
  }
});
