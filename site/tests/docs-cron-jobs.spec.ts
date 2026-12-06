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

// Cron reference: one anchored entry per cron, each with its narrated reel.

const REELS = [
  { cron: "shipwright-loop", title: "The Shipwright loop", slides: 9 },
  { cron: "shipwright-dev-task", title: "The dev-task phase", slides: 9 },
  { cron: "shipwright-review", title: "The review phase", slides: 9 },
  { cron: "shipwright-patch", title: "The patch phase", slides: 9 },
  { cron: "shipwright-merge", title: "The merge phase", slides: 8 },
  { cron: "shipwright-plan", title: "The plan phase", slides: 9 },
  { cron: "learn-dream", title: "Learn dream", slides: 9 },
];

for (const { cron, title, slides } of REELS) {
  test(`cron reference has an anchored ${cron} entry`, async ({ page }) => {
    await page.goto(`/docs/cron-jobs#${cron}`);
    await expect(page.locator(`h3#${cron}`)).toBeVisible();
  });

  test(`${cron} entry links to a reel that is served`, async ({
    page,
    request,
  }) => {
    await page.goto("/docs/cron-jobs");
    const play = page.locator(`[data-reel-play="${cron}"]`);
    await expect(play).toBeVisible();
    const href = await play.getAttribute("href");
    expect(href).toBe(`/reels/${cron}.sizzle.html`);
    const response = await request.get(href as string);
    expect(response.status()).toBe(200);
    expect(await response.text()).toContain(title);
  });

  test(`the ${cron} reel plays through to its last slide without errors`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(String(err)));
    await page.goto(`/reels/${cron}.sizzle.html`);
    await page.locator("#begin-silent").click();
    await expect(page.locator("#counter")).toContainText(`1 / ${slides}`);
    for (let i = 1; i < slides; i++) await page.locator("#next").click();
    await expect(page.locator("#counter")).toContainText(
      `${slides} / ${slides}`,
    );
    expect(errors).toEqual([]);
  });
}

test("every cron entry has the four reference lines", async ({ page }) => {
  await page.goto("/docs/cron-jobs");
  // One entry per reel cron, plus leak-patrol (no reel yet).
  const entries = REELS.length + 1;
  for (const label of ["Schedule:", "Produces:", "Outcomes:", "Learn more:"]) {
    await expect(page.locator("strong", { hasText: label })).toHaveCount(
      entries,
    );
  }
});

test("an on-page reel player loads nothing until it is opened", async ({
  page,
}) => {
  await page.goto("/docs/cron-jobs");
  const details = page.locator("figure.sw-reel details").first();
  await expect(details.locator("iframe")).toBeHidden();
  await details.locator("summary").click();
  await expect(details.locator("iframe")).toBeVisible();
});
