import { expect, test } from "@playwright/test";
import {
  SYSTEM_CRON_DOCS,
  SYSTEM_CRON_LEVEL_DOCS,
} from "../../plugins/shipwright/scripts/system-cron-text";

// Fulfill external font CDN requests immediately so 'load' fires offline.
test.beforeEach(async ({ page }) => {
  await page.route(
    /fonts\.googleapis\.com|fonts\.gstatic\.com|api\.fontshare\.com|googletagmanager\.com/,
    (route) =>
      route.fulfill({ status: 200, contentType: "text/css", body: "" }),
  );
});

const cronAnchors = Object.values(SYSTEM_CRON_DOCS).map((d) => d.docsAnchor);
const levelAnchors = Object.values(SYSTEM_CRON_LEVEL_DOCS).flatMap((row) =>
  Object.values(row).map((d) => d.docsAnchor),
);

test("every cron anchor resolves on the system crons page", async ({
  page,
}) => {
  await page.goto("/docs/system-crons");
  for (const anchor of cronAnchors) {
    await expect(page.locator(`[id="${anchor}"]`)).toHaveCount(1);
  }
});

test("every per-level anchor resolves on the system crons page", async ({
  page,
}) => {
  await page.goto("/docs/system-crons");
  expect(levelAnchors.length).toBe(35);
  for (const anchor of levelAnchors) {
    await expect(page.locator(`[id="${anchor}"]`)).toHaveCount(1);
  }
});
