import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

// Every narrated reel, on every docs page. The list is read from the deck
// sources (site/reels/*.sizzle.json) and the docs pages that embed them, so a
// new reel is covered without editing this file.

test.beforeEach(async ({ page }) => {
  await page.route(
    /fonts\.googleapis\.com|fonts\.gstatic\.com|api\.fontshare\.com|googletagmanager\.com/,
    (route) =>
      route.fulfill({ status: 200, contentType: "text/css", body: "" }),
  );
});

const SITE = join(import.meta.dirname, "..");
const DECK_DIR = join(SITE, "reels");
const DOCS_DIR = join(SITE, "src", "content", "docs");

const DECKS = readdirSync(DECK_DIR)
  .filter((file) => file.endsWith(".sizzle.json"))
  .sort()
  .map((file) => {
    const deck = JSON.parse(readFileSync(join(DECK_DIR, file), "utf8")) as {
      title: string;
      slides: unknown[];
    };
    return {
      name: file.replace(/\.sizzle\.json$/, ""),
      title: deck.title,
      slides: deck.slides.length,
    };
  });

/** Docs pages and the reels each one embeds. */
const EMBEDS = readdirSync(DOCS_DIR)
  .filter((file) => file.endsWith(".mdx"))
  .flatMap((file) => {
    const source = readFileSync(join(DOCS_DIR, file), "utf8");
    return [...source.matchAll(/<Reel\s+name="([^"]+)"/g)].map((m) => ({
      page: `/docs/${file.replace(/\.mdx$/, "")}`,
      name: m[1] as string,
    }));
  });

test("there is at least one reel, and every reel is embedded in a docs page", () => {
  expect(DECKS.length).toBeGreaterThan(0);
  const embedded = new Set(EMBEDS.map((e) => e.name));
  expect(DECKS.filter((d) => !embedded.has(d.name)).map((d) => d.name)).toEqual(
    [],
  );
});

for (const { name, title, slides } of DECKS) {
  test(`the ${name} reel is served and carries its title`, async ({
    request,
  }) => {
    const response = await request.get(`/reels/${name}.sizzle.html`);
    expect(response.status()).toBe(200);
    expect(await response.text()).toContain(title);
  });

  test(`the ${name} reel plays through to its last slide without errors`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(String(err)));
    await page.goto(`/reels/${name}.sizzle.html`);
    await page.locator("#begin-silent").click();
    await expect(page.locator("#counter")).toContainText(`1 / ${slides}`);
    for (let i = 1; i < slides; i++) await page.locator("#next").click();
    await expect(page.locator("#counter")).toContainText(
      `${slides} / ${slides}`,
    );
    expect(errors).toEqual([]);
  });
}

for (const { page: docsPage, name } of EMBEDS) {
  test(`${docsPage} links to the ${name} reel and keeps its player closed`, async ({
    page,
  }) => {
    await page.goto(docsPage);
    const play = page.locator(`[data-reel-play="${name}"]`);
    await expect(play).toBeVisible();
    expect(await play.getAttribute("href")).toBe(`/reels/${name}.sizzle.html`);
    const details = page
      .locator("figure.sw-reel", { has: play })
      .locator("details");
    await expect(details.locator("iframe")).toBeHidden();
    await details.locator("summary").click();
    await expect(details.locator("iframe")).toBeVisible();
  });
}
