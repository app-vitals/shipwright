/**
 * admin/e2e/real/member-tasks.e2e.ts
 *
 * Real-services smoke (admin-e2e-tests-2.1): the real admin app reading the
 * real task store, signed in with a minted session cookie.
 *   1. A seeded member loads /admin/tasks and sees a task from their repo
 *      (and not the seeded rows outside it).
 *   2. A request with no session is refused (redirect for page loads, 401
 *      for non-navigation requests).
 * Runs the same with self-serve off or on (E2E_REAL_SELF_SERVE).
 */

import { expect, test } from "@playwright/test";
import { ADMIN_URL, TITLES, USERS } from "./config.ts";
import { signIn } from "./cookies.ts";

test("seeded member loads Tasks and sees a task from the real task store", async ({
  context,
  page,
}) => {
  await signIn(context, USERS.member);
  const res = await page.goto("/admin/tasks");
  expect(res?.status()).toBe(200);
  await expect(page).toHaveURL(/\/admin\/tasks/);
  await expect(page.getByText(TITLES.taskInMemberRepo).first()).toBeVisible();
  // Sanity check on the seed: rows outside the member's repos stay hidden.
  await expect(page.getByText(TITLES.taskOutsideMemberRepo)).toHaveCount(0);
  await expect(page.getByText(TITLES.taskOtherAccount)).toHaveCount(0);
});

test("a request with no session is refused", async ({ page, request }) => {
  await page.goto("/admin/tasks");
  await expect(page).toHaveURL(/\/admin\/login/);

  const res = await request.get(`${ADMIN_URL}/admin/tasks`, {
    headers: { Accept: "application/json" },
    maxRedirects: 0,
  });
  expect([302, 401]).toContain(res.status());
});
