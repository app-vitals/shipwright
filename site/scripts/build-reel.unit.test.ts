import { describe, expect, test } from "bun:test";
import { allowedHexes, lintBrand } from "../brand/brand-lint";
import { applyBrand, brandRootBlock, tint } from "./build-reel";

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
