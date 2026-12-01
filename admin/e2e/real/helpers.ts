/**
 * admin/e2e/real/helpers.ts
 *
 * Small helpers shared by the role specs (admin, owner).
 */

import { expect, type Page } from "@playwright/test";
import { selfServeFromEnv } from "./config.ts";

/** Statuses that count as "refused" for a direct URL or write request. */
export const REFUSED = [403, 404];

/** Loads a page (expecting 200) and returns its visible text. */
export async function bodyText(page: Page, url: string): Promise<string> {
  const res = await page.goto(url);
  expect(res?.status(), url).toBe(200);
  return page.locator("body").innerText();
}

/**
 * TOLERANT(multi-account-3.4): true when an account owner's own-account access
 * is asserted strictly. The pinned agent package scopes owners by account only
 * with self-serve on; the next version does it always. With self-serve off the
 * old or new behavior is accepted. Cross-account isolation is never tolerant.
 * multi-account-3.4 deletes this flag and the helper below.
 */
export const OWN_ACCOUNT_STRICT = selfServeFromEnv() === "enabled";

/** Expects `text` to contain `needle` when strict; otherwise accepts either. */
export function expectOwnAccountVisible(text: string, needle: string): void {
  if (OWN_ACCOUNT_STRICT) expect(text).toContain(needle);
}

/**
 * TOLERANT(multi-account-3.4): like `bodyText`, but with self-serve off a
 * refused page returns "" instead of failing, so own-account list loads accept
 * old or new behavior. Strict (200 required) with self-serve on.
 */
export async function ownAccountBodyText(
  page: Page,
  url: string,
): Promise<string> {
  if (OWN_ACCOUNT_STRICT) return bodyText(page, url);
  const res = await page.goto(url);
  expect([200, ...REFUSED], url).toContain(res?.status());
  return res?.status() === 200 ? page.locator("body").innerText() : "";
}
