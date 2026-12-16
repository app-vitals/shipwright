import { expect, test } from "@playwright/test";
import { expectNoRuntimeJsBeyondAnalytics } from "./helpers";

// Fulfill external font CDN requests immediately so the page's 'load' event
// fires even when CI can't reach external networks.
test.beforeEach(async ({ page }) => {
  await page.route(
    /fonts\.googleapis\.com|fonts\.gstatic\.com|api\.fontshare\.com|googletagmanager\.com/,
    (route) =>
      route.fulfill({ status: 200, contentType: "text/css", body: "" }),
  );
});

test("crew route responds 200 with the h1", async ({ page }) => {
  const response = await page.goto("/crew/");
  expect(response?.status()).toBe(200);
  await expect(
    page.getByRole("heading", { level: 1, name: "Join the Crew." }),
  ).toBeVisible();
});

test("crew page renders the three levels in order", async ({ page }) => {
  await page.goto("/crew/");
  const levels = await page
    .getByRole("heading", { level: 3 })
    .allTextContents();
  expect(levels).toEqual(["Deckhand", "First Mate", "Master Builder"]);
});

test("crew page renders the apply form posting to Kit", async ({ page }) => {
  await page.goto("/crew/");
  const form = page.getByTestId("crew-apply-form");
  await expect(form).toHaveAttribute(
    "action",
    "https://app.kit.com/forms/10334746/subscriptions",
  );
  await expect(form).toHaveAttribute("method", "post");
  for (const name of [
    "fields[first_name]",
    "email_address",
    "fields[link_to_public_build]",
    "fields[what_did_you_build_and_what_happened]",
  ]) {
    await expect(form.locator(`[name="${name}"]`)).toHaveAttribute(
      "required",
      "",
    );
  }
  await expect(form.locator("input[type=email]")).toHaveCount(1);
  await expect(form.locator("textarea")).toHaveCount(1);
  await expect(
    form.locator('[name="fields[github_profile]"]'),
  ).not.toHaveAttribute("required", "");
  await expect(
    form.getByRole("button", { name: "Apply to join the crew" }),
  ).toBeVisible();
});

test("thanks page responds 200 with the confirmation copy and no runtime JS", async ({
  page,
}) => {
  const response = await page.goto("/crew/thanks/");
  expect(response?.status()).toBe(200);
  await expect(page.getByText("Application received.")).toBeVisible();
  await expect(
    page.getByText("click the link in it", { exact: false }),
  ).toBeVisible();
  await expectNoRuntimeJsBeyondAnalytics(page);
});

test("confirmed page responds 200 with the confirmation copy, Discussions link and no runtime JS", async ({
  page,
}) => {
  const response = await page.goto("/crew/confirmed/");
  expect(response?.status()).toBe(200);
  await expect(
    page.getByRole("heading", { level: 1, name: "You're confirmed." }),
  ).toBeVisible();
  await expect(page.getByRole("main")).toContainText(
    "Your application is in. We read every one and reply within a week or so.",
  );
  await expect(page.getByRole("main")).toContainText("and keep shipping.");
  await expect(
    page
      .getByRole("main")
      .getByRole("link", { name: "GitHub Discussions" }),
  ).toHaveAttribute(
    "href",
    "https://github.com/app-vitals/shipwright/discussions",
  );
  await expectNoRuntimeJsBeyondAnalytics(page);
});

test("crew page ships no runtime JS beyond the analytics tag", async ({
  page,
}) => {
  await page.goto("/crew/");
  await expectNoRuntimeJsBeyondAnalytics(page);
});

test("footer links Crew to /crew/", async ({ page }) => {
  await page.goto("/crew/");
  await expect(
    page.getByRole("navigation", { name: "Footer" }).getByRole("link", {
      name: "Crew",
      exact: true,
    }),
  ).toHaveAttribute("href", "/crew/");
});
