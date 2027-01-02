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

// /vs/factory — the dedicated Shipwright-vs-Factory comparison page (VFC-1).
// Copy discipline enforced here mirrors compare.spec.ts and vs-devin.spec.ts:
// a verified-as-of date on every Factory claim, no pricing figures, and no
// overstated Shipwright enterprise-security claims (SOC 2 / ISO / SCIM /
// secret-scanning / OpenTelemetry / airgapped are Factory-only, not shipped).

test("vs/factory route responds 200", async ({ page }) => {
  const response = await page.goto("/vs/factory");
  expect(response?.status()).toBe(200);
});

test("page title targets the open, tests-first alternative to Factory Missions", async ({
  page,
}) => {
  await page.goto("/vs/factory");
  expect(await page.title()).toContain("tests-first alternative to Factory Missions");
});

test("page ships no runtime JS beyond the analytics tag", async ({ page }) => {
  await page.goto("/vs/factory");
  await expectNoRuntimeJsBeyondAnalytics(page);
});

test("H1 leads with the Shipwright vs Factory framing", async ({ page }) => {
  await page.goto("/vs/factory");
  await expect(page.locator("h1")).toContainText(/Shipwright vs Factory/i);
});

test("dimension table covers plan approval and tests-first", async ({
  page,
}) => {
  await page.goto("/vs/factory");
  const tableText =
    (await page.locator("table").first().textContent())?.toLowerCase() ?? "";
  expect(tableText).toContain("plan approval");
  expect(tableText).toContain("tests-first");
  expect(tableText).toContain("license");
  expect(tableText).toContain("deployment");
});

test("does not overstate Shipwright's enterprise security — Factory-only claims stay on Factory's side", async ({
  page,
}) => {
  await page.goto("/vs/factory");
  const text = (await page.locator("main").textContent()) ?? "";
  expect(text).toContain("SSO via Okta OIDC");
  // Factory-only certifications/features must not be claimed for Shipwright.
  const shipwrightCellText =
    (await page
      .locator("table tr", { hasText: "Enterprise security" })
      .locator("td")
      .nth(1)
      .textContent()) ?? "";
  expect(shipwrightCellText).not.toMatch(/SOC 2|ISO|SCIM|secret-scanning|OpenTelemetry|airgapped/i);
});

test("'Choose Factory when' section is present", async ({ page }) => {
  await page.goto("/vs/factory");
  await expect(
    page.getByRole("heading", { name: /Choose Factory when/i }).first(),
  ).toBeVisible();
  const text = (await page.locator("main").textContent())?.toLowerCase() ?? "";
  expect(text).toContain("choose shipwright when");
});

test("every Factory claim carries a citation link, and the page shows a verified-as-of date", async ({
  page,
}) => {
  await page.goto("/vs/factory");
  await expect(page.getByText(/facts verified as of/i)).toBeVisible();
  await expect(
    page.locator('a[href*="factory.com"]').first(),
  ).toBeVisible();
});

// Every dimension row that carries a citation in the page's source data
// (comparisonRows), mapped to how many citation links that row's Factory
// cell must render. Rows with no citation (License, Open
// source) are intentionally excluded — they make no non-obvious Factory
// claim. Kept in sync manually with site/src/pages/vs/factory.astro's
// comparisonRows: a future edit that silently drops a citation from any of
// these rows will fail this test.
const CITED_ROWS: Record<string, number> = {
  // Cites the Factory Private launch, network-and-deployment docs, and airgapped docs.
  Deployment: 3,
  Models: 1,
  "Plan approval": 2,
  "Tests-first": 2,
  Orchestration: 1,
  "Team visibility": 1,
  // Bundles five distinct Factory claims (SCIM, SOC 2/ISO, Droid Shield,
  // OpenTelemetry, airgapped) — each cited at its own dedicated source.
  "Enterprise security": 5,
  "Slack workflow": 1,
};

test("every cited Factory claim row renders its citation link(s) — per row, not just anywhere on the page", async ({
  page,
}) => {
  await page.goto("/vs/factory");
  for (const [dimension, expectedLinkCount] of Object.entries(CITED_ROWS)) {
    // Scope to the row whose *dimension* (first) cell matches exactly —
    // `hasText` on the whole row would also match rows whose Factory-side
    // prose happens to mention another row's label (e.g. "Enterprise
    // security"'s copy mentions "airgapped deployment", which would
    // otherwise also match the "Deployment" row filter).
    const row = page.locator("table tr").filter({
      has: page.locator("td").first().getByText(dimension, { exact: true }),
    });
    await expect(
      row.locator('td a[href*="factory.com"]'),
    ).toHaveCount(expectedLinkCount);
  }
});

test("Deployment row names Factory Private as private preview, by request, and links its source", async ({
  page,
}) => {
  await page.goto("/vs/factory");
  const row = page.locator("table tr").filter({
    has: page.locator("td").first().getByText("Deployment", { exact: true }),
  });
  await expect(row).toContainText("Factory Private");
  await expect(row).toContainText("private preview, by request");
  await expect(
    row.locator('a[href="https://factory.com/news/factory-private"]'),
  ).toHaveCount(1);
});

test("no Factory citation still points at the retired factory.ai domain", async ({
  page,
}) => {
  await page.goto("/vs/factory");
  await expect(page.locator('main a[href*="factory.ai"]')).toHaveCount(0);
});

test("page is verified as of January 2, 2027 and drops the deprecated Missions wording", async ({
  page,
}) => {
  await page.goto("/vs/factory");
  const main = page.locator("main");
  await expect(main).toContainText("Facts verified as of January 2, 2027");
  await expect(main).not.toContainText(/Missions|Mission Control/i);
});

// Exact Factory-side copy and citation hrefs for the rows rewritten when
// Workstreams replaced Missions. CITED_ROWS only counts factory.com links, so
// a wrong Factory page or stale copy would still pass there.
const WORKSTREAMS_ROWS: Record<string, { copy: string; hrefs: string[] }> = {
  "Plan approval": {
    copy: "Opt-in — Spec Mode, which can be set as the session default; out of the box there is no plan gate.",
    hrefs: [
      "https://docs.factory.com/autonomy-and-safety/specification-mode",
      "https://docs.factory.com/llms-full.txt",
    ],
  },
  "Tests-first": {
    copy: "No — no test-first requirement. Automated QA and code review gate merges only if you make them required checks in your branch rules.",
    hrefs: [
      "https://docs.factory.com/automations/automated-qa",
      "https://docs.factory.com/automations/code-review-ci",
    ],
  },
  Orchestration: {
    copy: "A workstream orchestrator splits the goal into tasks and coordinates agents.",
    hrefs: ["https://docs.factory.com/workstreams/overview"],
  },
  "Team visibility": {
    copy: "Workstream task list and PR view.",
    hrefs: ["https://docs.factory.com/workstreams/tasks"],
  },
};

for (const [dimension, { copy, hrefs }] of Object.entries(WORKSTREAMS_ROWS)) {
  test(`${dimension} row carries the current Factory copy and cites the exact Factory docs pages`, async ({
    page,
  }) => {
    await page.goto("/vs/factory");
    const factoryCell = page
      .locator("table tr")
      .filter({
        has: page.locator("td").first().getByText(dimension, { exact: true }),
      })
      .locator("td")
      .nth(2);
    await expect(factoryCell).toContainText(copy);
    const actualHrefs = await factoryCell
      .locator("a")
      .evaluateAll((links) => links.map((a) => a.getAttribute("href")));
    expect(actualHrefs).toEqual(hrefs);
  });
}

test("no citation still points at Factory's deprecated Missions docs", async ({
  page,
}) => {
  await page.goto("/vs/factory");
  await expect(page.locator('main a[href*="/missions/"]')).toHaveCount(0);
});

test("page markets no pricing anywhere", async ({ page }) => {
  await page.goto("/vs/factory");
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

// MESSAGING.md D5: no tier name may appear on /vs/*, for Shipwright or any
// named competitor. Economics are framed qualitatively ("their commercial
// offering") rather than by naming Factory's plan tiers.
test("page names no competitor pricing tier", async ({ page }) => {
  await page.goto("/vs/factory");
  await expectBannedPhrasesAbsent(page, [
    "enterprise tier",
    "enterprise plan",
    "enterprise-only",
    "enterprise or max",
    "max tier",
    "missions-tier",
    "premium tier",
  ]);
});

test("CTA repeats the install command and links GitHub + a rollout conversation", async ({
  page,
}) => {
  await page.goto("/vs/factory");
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

test("/compare links to the full /vs/factory comparison", async ({ page }) => {
  await page.goto("/compare");
  await expect(
    page.getByRole("link", { name: /full.*Shipwright vs Factory comparison/i }),
  ).toHaveAttribute("href", "/vs/factory");
});
