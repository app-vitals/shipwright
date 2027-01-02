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

// /self-hosted — the fully-in-your-cloud-vs-hybrid architecture comparison
// page (DVN-3.1/3.2). Copy discipline mirrors vs-devin.spec.ts: citations on
// every competitor claim, no pricing figures, and OpenCode is never named.

test("self-hosted route responds 200", async ({ page }) => {
  const response = await page.goto("/self-hosted");
  expect(response?.status()).toBe(200);
});

test("page title targets the run-coding-agents-on-your-own-infrastructure query", async ({
  page,
}) => {
  await page.goto("/self-hosted");
  expect(await page.title()).toBe(
    "Run AI coding agents on your own infrastructure | Shipwright",
  );
});

test("page ships no runtime JS beyond the analytics tag", async ({ page }) => {
  await page.goto("/self-hosted");
  await expectNoRuntimeJsBeyondAnalytics(page);
});

test("architecture comparison distinguishes fully-in-your-cloud from hybrid, with citations per competitor row", async ({
  page,
}) => {
  await page.goto("/self-hosted");
  const text = (await page.locator("main").textContent())?.toLowerCase() ?? "";
  expect(text).toContain("fully in your own cloud");
  expect(text).toContain("hybrid");
  for (const tool of ["shipwright", "cursor", "openhands", "coder agents", "devin", "factory"]) {
    expect(text).toContain(tool);
  }
  // Every non-Shipwright row carries a [source] citation link.
  const sourceLinks = await page.getByRole("link", { name: /source/i }).count();
  expect(sourceLinks).toBeGreaterThanOrEqual(5);
});

test("OpenCode is never named on this page", async ({ page }) => {
  await page.goto("/self-hosted");
  const text = (await page.locator("body").textContent())?.toLowerCase() ?? "";
  expect(text).not.toContain("opencode");
});

test("Devin row links out to the full /vs/devin comparison", async ({
  page,
}) => {
  await page.goto("/self-hosted");
  await expect(
    page.getByRole("link", { name: "/vs/devin →", exact: true }),
  ).toHaveAttribute("href", "/vs/devin");
});

test("page markets no pricing anywhere", async ({ page }) => {
  await page.goto("/self-hosted");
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

// MESSAGING.md D5: no tier name may appear on /self-hosted, for Shipwright or
// any named competitor. Gating is described qualitatively ("sales-gated")
// instead of by naming a vendor's plan tier.
test("page names no competitor pricing tier", async ({ page }) => {
  await page.goto("/self-hosted");
  await expectBannedPhrasesAbsent(page, [
    "enterprise tier",
    "enterprise plan",
    "enterprise-only",
    "enterprise-gated",
    "enterprise sales",
    "max tier",
    "fully airgapped tier",
  ]);
});

test("facts carry a verified-as-of date", async ({ page }) => {
  await page.goto("/self-hosted");
  await expect(
    page.getByText("Facts verified as of January 2, 2027"),
  ).toBeVisible();
});

test("Grok Build row states opt-in plan review and vendor-hosted publishing, with citations", async ({
  page,
}) => {
  await page.goto("/self-hosted");
  const row = page.getByRole("row", { name: /grok build, formerly cursor/i });
  await expect(row).toContainText(
    "Plan review is opt-in, and app publishing goes to Grok Build's hosting rather than yours.",
  );
  await expect(row).not.toContainText("No spec phase, no deploy stage");
  for (const url of [
    "https://docs.grok.com/build/agents-window/agent/plan-mode",
    "https://cursor.com/changelog/build-live-apps",
  ]) {
    await expect(row.locator(`a[href="${url}"]`)).toHaveCount(1);
  }
});

test("CTA repeats the install command and links GitHub + a rollout conversation", async ({
  page,
}) => {
  await page.goto("/self-hosted");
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

// SAUL-SHF-1.1: the meta description must not claim inference stays out of
// someone else's cloud. The Anthropic API is a required egress (docs/security).
test("meta description is honest about where model calls go", async ({
  page,
}) => {
  await page.goto("/self-hosted");
  const description =
    (await page.locator('meta[name="description"]').getAttribute("content")) ?? "";
  expect(description).not.toMatch(/inference in someone else's cloud/i);
  expect(description).toMatch(/Model calls go to Anthropic/);
});

test("compliance FAQ renders, links /docs/security, and matches its FAQPage JSON-LD", async ({
  page,
}) => {
  await page.goto("/self-hosted");
  const section = page.locator("section", {
    has: page.getByRole("heading", {
      name: "Questions security and compliance teams ask",
    }),
  });
  const questions = (await section.locator("h3").allTextContents()).map((q) =>
    q.trim(),
  );
  expect(questions).toHaveLength(4);
  await expect(
    section.getByRole("link", { name: /security architecture/i }),
  ).toHaveAttribute("href", "/docs/security");

  const blocks = await page
    .locator('script[type="application/ld+json"]')
    .allTextContents();
  const faq = blocks
    .map((b) => JSON.parse(b))
    .find((d) => d["@type"] === "FAQPage");
  expect(faq, "FAQPage JSON-LD block").toBeTruthy();
  expect(faq.mainEntity.map((q: { name: string }) => q.name)).toEqual(questions);
});

// Strategy rule: never claim PCI, HIPAA or other certifications on this page.
test("page makes no PCI or HIPAA claim", async ({ page }) => {
  await page.goto("/self-hosted");
  await expectBannedPhrasesAbsent(page, ["hipaa", "pci"]);
});
