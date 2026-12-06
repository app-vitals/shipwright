import { describe, expect, test } from "bun:test";
import { allowedHexes, lintBrand } from "../brand/brand-lint";
import tokens from "../brand/tokens.json";
import {
  applyBrand,
  applyBrandStyles,
  applyLogo,
  brandRootBlock,
  extractAudio,
  FONT_LINKS,
  logoLockup,
  tint,
} from "./build-reel";

describe("tint", () => {
  test("turns a hex colour into an rgba tint", () => {
    expect(tint("#F87171", 0.14)).toBe("rgba(248,113,113,0.14)");
  });

  test("rejects anything that is not a 6-digit hex colour", () => {
    expect(() => tint("red", 0.1)).toThrow();
    expect(() => tint("#FFF", 0.1)).toThrow();
  });
});

describe("brandRootBlock", () => {
  test("uses only brand colours", () => {
    expect(lintBrand(brandRootBlock(), allowedHexes()).offBrandHexes).toEqual(
      [],
    );
  });

  test("defines every variable the deck template reads", () => {
    const block = brandRootBlock();
    for (const name of [
      "--bg",
      "--surface",
      "--surface2",
      "--border",
      "--accent",
      "--accent-soft",
      "--green",
      "--green-soft",
      "--red",
      "--red-soft",
      "--yellow",
      "--yellow-soft",
      "--text",
      "--heading",
      "--text-muted",
      "--mono",
      "--font-body",
      "--font-display",
      "--accent-strong",
      "--on-accent",
      "--info",
      "--info-soft",
    ]) {
      expect(block).toContain(`  ${name}: `);
    }
  });
});

describe("applyBrand", () => {
  const template =
    "<style>\n:root {\n  --bg: #0f1117;\n  --red: #f75f5f;\n}\nbody { color: var(--text); }\n</style>";

  test("replaces the template palette and leaves the rest alone", () => {
    const out = applyBrand(template);
    expect(out).not.toContain("#0f1117");
    expect(out).toContain("body { color: var(--text); }");
    expect(lintBrand(out, allowedHexes()).offBrandHexes).toEqual([]);
  });

  test("fails loudly when the reel has no palette block", () => {
    expect(() => applyBrand("<style>body{}</style>")).toThrow(/:root/);
  });
});

describe("extractAudio", () => {
  const clip = (text: string) => Buffer.from(text).toString("base64");
  const reel = [
    `<audio data-part="main" preload="auto" src="data:audio/mp4;base64,${clip("one")}"></audio>`,
    `<audio data-part="detail" preload="auto" src="data:audio/mp4;base64,${clip("two")}"></audio>`,
    "<p>slide</p>",
  ].join("\n");

  test("moves each clip to a numbered file beside the reel", () => {
    const { html, files } = extractAudio(reel, "my-reel");
    expect(files.map((f) => f.path)).toEqual([
      "my-reel/01.m4a",
      "my-reel/02.m4a",
    ]);
    expect(Buffer.from(files[0]?.bytes ?? []).toString()).toBe("one");
    expect(Buffer.from(files[1]?.bytes ?? []).toString()).toBe("two");
    expect(html).toContain(
      '<audio data-part="main" preload="none" src="my-reel/01.m4a"></audio>',
    );
    expect(html).toContain(
      '<audio data-part="detail" preload="none" src="my-reel/02.m4a"></audio>',
    );
    expect(html).toContain("<p>slide</p>");
    expect(html).not.toContain("base64");
  });

  test("a reel with no audio is returned unchanged", () => {
    expect(extractAudio("<p>silent</p>", "my-reel")).toEqual({
      html: "<p>silent</p>",
      files: [],
    });
  });

  test("fails loudly when embedded audio is left behind", () => {
    const odd = '<audio src="data:audio/ogg;base64,AAAA"></audio>';
    expect(() => extractAudio(odd, "my-reel")).toThrow(/data: URI/);
  });
});

describe("applyLogo", () => {
  const reel = [
    "<style>\nbody { margin: 0; }\n</style>",
    '<header class="deck-bar">',
    "    <strong>My reel</strong>",
    '    <span id="counter"></span>',
    "</header>",
    '<div class="start" id="start">',
    "  <h1>My reel</h1>",
    "</div>",
  ].join("\n");

  test("puts the lockup in the top bar, before the title", () => {
    const out = applyLogo(reel);
    expect(out).toContain(
      `<span class="sw-bar-left">${logoLockup(22)}<strong>My reel</strong></span>`,
    );
    expect(out).toContain('<span id="counter"></span>');
  });

  test("puts a larger lockup on the start screen, above the title", () => {
    const out = applyLogo(reel);
    const start = out.indexOf('<div class="start" id="start">');
    const lockup = out.indexOf(logoLockup(34));
    expect(lockup).toBeGreaterThan(start);
    expect(lockup).toBeLessThan(out.indexOf("<h1>My reel</h1>"));
  });

  test("adds the lockup styles and no off-brand colour", () => {
    const out = applyLogo(reel);
    expect(out).toContain(".sw-lockup {");
    expect(out).toContain("body { margin: 0; }");
    expect(lintBrand(out, allowedHexes()).offBrandHexes).toEqual([]);
  });

  test("the lockup names the brand and uses the site icon", () => {
    const lockup = logoLockup(22);
    expect(lockup).toContain('aria-label="Shipwright Harness"');
    expect(lockup).toContain('src="/shipwright-icon.svg"');
    expect(lockup).toContain("Shipwright <span>Harness</span>");
  });

  test("handles the newer sizzle template, which wraps the bar title", () => {
    const newer = reel.replace(
      "    <strong>My reel</strong>",
      '    <span class="bar-left"><strong>My reel</strong></span>',
    );
    const out = applyLogo(newer);
    expect(out).toContain(
      `<span class="sw-bar-left">${logoLockup(22)}<strong>My reel</strong></span>`,
    );
    expect(out).not.toContain('class="bar-left"');
    expect(out.split('class="sw-lockup"').length - 1).toBe(2);
  });

  test("fails loudly when the template markup is missing", () => {
    expect(() => applyLogo("<style></style><p>no bar</p>")).toThrow(/deck-bar/);
    expect(() =>
      applyLogo(
        '<style></style><header class="deck-bar"><strong>t</strong></header>',
      ),
    ).toThrow(/start screen/);
  });
});

describe("brand rules (site/brand/BRAND.md)", () => {
  const block = brandRootBlock();
  const styled = applyBrandStyles("<head>\n<style>\nbody{}\n</style></head>");

  test("green is the hero: the accent is the brand colour, not support blue", () => {
    expect(block).toContain(`  --accent: ${tokens.color.brand.default};`);
    expect(block).toContain(`  --accent-strong: ${tokens.color.brand.strong};`);
    expect(block).toContain(`  --accent-soft: ${tokens.color.brand.soft};`);
    expect(block).toContain(`  --info: ${tokens.color.support.patriotBright};`);
  });

  test("primary buttons are green fill with navy text, darker on hover", () => {
    expect(block).toContain(
      `  --on-accent: ${tokens.color.brand.onBrandText};`,
    );
    expect(styled).toContain(".btn.primary { color: var(--on-accent); }");
    expect(styled).toContain(
      ".btn.primary:hover:not(:disabled) { background: var(--accent-strong);",
    );
  });

  test("info callouts and figures keep the supporting blue", () => {
    expect(styled).toContain(
      ".callout.blue { background: var(--info-soft); border-color: var(--info); }",
    );
  });

  test("headings use the display font and labels the mono font", () => {
    expect(block).toContain(`  --font-display: ${tokens.font.display};`);
    expect(styled).toMatch(
      /\.slide h2, \.start h1[^{]*\{ font-family: var\(--font-display\)/,
    );
    expect(styled).toMatch(/\.detail-label[^{]*\{ font-family: var\(--mono\)/);
  });

  test("text read at length uses the body colour, not the muted one", () => {
    expect(styled).toMatch(/\.caption[^{]*\{ color: var\(--text\); \}/);
  });

  test("loads the brand fonts before the styles, with no off-brand colour", () => {
    expect(styled.indexOf(FONT_LINKS)).toBeGreaterThan(-1);
    expect(styled.indexOf(FONT_LINKS)).toBeLessThan(styled.indexOf("<style>"));
    expect(FONT_LINKS).toContain("family=Space+Grotesk");
    expect(FONT_LINKS).toContain("general-sans");
    expect(lintBrand(styled, allowedHexes()).offBrandHexes).toEqual([]);
  });

  test("the wordmark is display font, bold then medium in brand green", () => {
    const out = applyLogo(
      '<style></style><header class="deck-bar"><strong>t</strong></header><div class="start" id="start"></div>',
    );
    expect(out).toContain("font-family: var(--font-display)");
    expect(out).toContain(".sw-lockup b { font-weight: 700; }");
    expect(out).toContain(
      ".sw-lockup span { color: var(--accent); font-weight: 500; }",
    );
  });

  test("fails loudly when there is no style block", () => {
    expect(() => applyBrandStyles("<p>bare</p>")).toThrow(/<style>/);
  });
});
