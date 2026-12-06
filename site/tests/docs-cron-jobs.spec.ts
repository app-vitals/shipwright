import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

// Fulfill external font CDN requests immediately so the page's 'load' event
// fires even when CI can't reach external networks.
test.beforeEach(async ({ page }) => {
  await page.route(
    /fonts\.googleapis\.com|fonts\.gstatic\.com|api\.fontshare\.com|googletagmanager\.com/,
    (route) =>
      route.fulfill({ status: 200, contentType: "text/css", body: "" }),
  );
});

// Cron jobs guide page tests (UDG-1.3)

test("GET /docs/cron-jobs returns 200", async ({ page }) => {
  const response = await page.goto("/docs/cron-jobs");
  expect(response?.status()).toBe(200);
});

test("cron-jobs page has h1 heading", async ({ page }) => {
  await page.goto("/docs/cron-jobs");
  const h1 = page.locator("h1");
  await expect(h1).toBeVisible();
});

test("sidebar is present on cron-jobs page", async ({ page }) => {
  await page.goto("/docs/cron-jobs");
  const sidebar = page.locator("nav[aria-label='Docs navigation']");
  await expect(sidebar).toBeVisible();
});

test("cron-jobs page has a 'how crons work' section", async ({ page }) => {
  await page.goto("/docs/cron-jobs");
  const heading = page.locator("h2", { hasText: /how crons work/i });
  await expect(heading).toBeVisible();
});

test("cron-jobs page has an 'investigating a cron' section", async ({
  page,
}) => {
  await page.goto("/docs/cron-jobs");
  const heading = page.locator("h2", { hasText: /investigating a cron/i });
  await expect(heading).toBeVisible();
});

test("prev navigation link is present on cron-jobs page", async ({ page }) => {
  await page.goto("/docs/cron-jobs");
  // prev → admin-console
  const prevLink = page.locator("a[data-nav='prev']");
  await expect(prevLink).toBeVisible();
  expect(await prevLink.getAttribute("href")).toBe("/docs/admin-console");
});

test("next navigation link is present on cron-jobs page", async ({ page }) => {
  await page.goto("/docs/cron-jobs");
  // next → system-crons
  const nextLink = page.locator("a[data-nav='next']");
  await expect(nextLink).toBeVisible();
  expect(await nextLink.getAttribute("href")).toBe("/docs/system-crons");
});

// Cron reference: one anchored entry per cron. Entries are read from the page
// source, so adding a cron's entry needs no change here. Reels are covered for
// every docs page by reels.spec.ts.

const PAGE_SOURCE = readFileSync(
  join(import.meta.dirname, "..", "src", "content", "docs", "cron-jobs.mdx"),
  "utf8",
);
const ENTRIES = [...PAGE_SOURCE.matchAll(/<h3 id="([a-z0-9-]+)">/g)].map(
  (m) => m[1] as string,
);

test("the cron reference lists at least the loop and its phases", () => {
  for (const cron of [
    "shipwright-loop",
    "shipwright-dev-task",
    "learn-dream",
  ]) {
    expect(ENTRIES).toContain(cron);
  }
});

for (const cron of ENTRIES) {
  test(`cron reference has an anchored ${cron} entry`, async ({ page }) => {
    await page.goto(`/docs/cron-jobs#${cron}`);
    await expect(page.locator(`h3#${cron}`)).toBeVisible();
  });
}

test("every cron entry has the four reference lines", async ({ page }) => {
  await page.goto("/docs/cron-jobs");
  for (const label of ["Schedule:", "Produces:", "Outcomes:", "Learn more:"]) {
    await expect(page.locator("strong", { hasText: label })).toHaveCount(
      ENTRIES.length,
    );
  }
});
