/**
 * admin/e2e/real/helpers.ts
 *
 * Small helpers shared by the role specs (admin, owner).
 */

import { expect, type Page } from "@playwright/test";

/** Statuses that count as "refused" for a direct URL or write request. */
export const REFUSED = [403, 404];

/** Loads a page (expecting 200) and returns its visible text. */
export async function bodyText(page: Page, url: string): Promise<string> {
  const res = await page.goto(url);
  expect(res?.status(), url).toBe(200);
  return page.locator("body").innerText();
}
