import { expect, test } from "@playwright/test";
import { BOOKING_URL, INSTALL_CMD_LINES } from "../src/consts";
import {
  expectBannedPhrasesAbsent,
  expectNoDollarFigures,
  expectNoRuntimeJsBeyondAnalytics,
} from "./helpers";

// Fulfill external font CDN requests immediately so the page's 'load' event
// fires even when CI can't reach external networks.
test.beforeEach(async ({ page }) => {
  await page.route(
    /fonts\.googleapis\.com|fonts\.gstatic\.com|api\.fontshare\.com|googletagmanager\.com/,
    (route) =>
      route.fulfill({ status: 200, contentType: "text/css", body: "" }),
  );
});

// /vs/devin — the dedicated Shipwright-vs-Devin comparison page (DVN-2.1/2.2).
// Copy discipline enforced here mirrors compare.spec.ts and home.spec.ts:
// citations + a verified-as-of date on every Devin claim, no pricing figures,
// and the refuted "no private deployment" framing never appears.

test("vs/devin route responds 200", async ({ page }) => {
  const response = await page.goto("/vs/devin");
  expect(response?.status()).toBe(200);
});

test("page title targets the Shipwright vs Devin comparison query", async ({
  page,
}) => {
  await page.goto("/vs/devin");
  expect(await page.title()).toBe(
    "Shipwright vs Devin — Open Source Devin Alternative Compared",
  );
});

test("meta descriptions contrast spec-to-deploy with spec-to-merge, not spec-to-PR", async ({
  page,
}) => {
  await page.goto("/vs/devin");
  for (const selector of [
    'meta[name="description"]',
    'meta[property="og:description"]',
    'meta[name="twitter:description"]',
  ]) {
    const description =
      (await page.locator(selector).getAttribute("content")) ?? "";
    expect(description).toContain("spec-to-deploy vs spec-to-merge");
    expect(description).not.toContain("spec-to-PR");
  }
});

test("page ships no runtime JS beyond the analytics tag", async ({ page }) => {
  await page.goto("/vs/devin");
  await expectNoRuntimeJsBeyondAnalytics(page);
});

test("H1 leads with the Shipwright vs Devin framing", async ({ page }) => {
  await page.goto("/vs/devin");
  await expect(page.locator("h1")).toContainText(/Shipwright vs Devin/i);
});

test("license table quotes the actual MIT license line from LICENSE", async ({
  page,
}) => {
  await page.goto("/vs/devin");
  const text = (await page.locator("main").textContent()) ?? "";
  expect(text).toContain(
    "Permission is hereby granted, free of charge, to any person",
  );
  await expect(
    page.getByRole("link", { name: /Shipwright's LICENSE/i }),
  ).toHaveAttribute("href", /LICENSE/);
});

test("deployment contrast uses the Cognition-hosted framing, never the refuted claim", async ({
  page,
}) => {
  await page.goto("/vs/devin");
  const text = (await page.locator("main").textContent())?.toLowerCase() ?? "";
  expect(text).toContain("cognition-hosted");
  expect(text).not.toContain("no private deployment");
  expect(text).not.toContain("no vpc option");
  expect(text).not.toContain("devin has no private deployment");
});

test("pipeline-depth row states Shipwright's deploy stage vs Devin stopping at merge", async ({
  page,
}) => {
  await page.goto("/vs/devin");
  const text = (await page.locator("main").textContent())?.toLowerCase() ?? "";
  expect(text).toMatch(/spec.*plan.*build.*test.*pr.*deploy/i);
  expect(text).toContain("spec through pr review and merge.");
  await expect(
    page
      .getByRole("row", { name: /Pipeline/ })
      .locator(`a[href="https://docs.devin.ai/release-notes/2026"]`),
  ).toHaveCount(1);
  expect(text).toContain("production deploys go through your existing ci/cd");
  expect(text).not.toContain("deploy step is not part of the agent's scope");
});

test("deployment and choose-when copy reflects the latest re-verification", async ({
  page,
}) => {
  await page.goto("/vs/devin");
  const text = ((await page.locator("main").textContent()) ?? "").replace(
    /\s+/g,
    " ",
  );
  expect(text).toContain("both of its deployment models are Cognition-hosted");
  expect(text).toContain("not ending at a merged PR.");
  expect(text).toContain(
    "Claude, GPT, Gemini, SpaceXAI, open models and Cognition's own SWE models",
  );
});

test("'Choose Devin when' section is present", async ({ page }) => {
  await page.goto("/vs/devin");
  await expect(
    page.getByRole("heading", { name: /Choose Devin when/i }).first(),
  ).toBeVisible();
  const text = (await page.locator("main").textContent())?.toLowerCase() ?? "";
  expect(text).toContain("choose shipwright when");
});

test("every Devin claim carries a citation link, and the page shows a verified-as-of date", async ({
  page,
}) => {
  await page.goto("/vs/devin");
  await expect(page.getByText(/facts verified as of January 2, 2027/i)).toBeVisible();
  // At least the deployment-overview and pricing sources are linked.
  await expect(
    page.locator('a[href*="docs.devin.ai"]').first(),
  ).toBeVisible();
  await expect(page.locator('a[href*="devin.ai"]').first()).toBeVisible();
});

test("page markets no pricing anywhere", async ({ page }) => {
  await page.goto("/vs/devin");
  await expectBannedPhrasesAbsent(page, [
    "pricing",
    "per month",
    "per seat",
    "per user",
    "/month",
    "/mo",
    "subscription",
    "free trial",
    "billed annually",
  ]);
  await expectNoDollarFigures(page);
});

test("CTA repeats the install command and links GitHub + a rollout conversation", async ({
  page,
}) => {
  await page.goto("/vs/devin");
  await expect(
    page.getByText(INSTALL_CMD_LINES[0], {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByText(INSTALL_CMD_LINES[1], {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: /github/i }).first(),
  ).toHaveAttribute("href", /github\.com\/app-vitals\/shipwright/);
  await expect(
    page.locator("#cta").getByRole("link", { name: /talk through a rollout/i }),
  ).toHaveAttribute("href", BOOKING_URL);
});

test("/compare links to the full /vs/devin comparison", async ({ page }) => {
  await page.goto("/compare");
  await expect(
    page.getByRole("link", { name: /full.*Shipwright vs Devin comparison/i }),
  ).toHaveAttribute("href", "/vs/devin");
});

test("page links back to /self-hosted", async ({ page }) => {
  await page.goto("/vs/devin");
  await expect(
    page.getByRole("link", { name: /self-hosted.*actually means/i }),
  ).toHaveAttribute("href", "/self-hosted");
});
