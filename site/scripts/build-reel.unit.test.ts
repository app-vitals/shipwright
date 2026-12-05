import { describe, expect, test } from "bun:test";
import { allowedHexes, lintBrand } from "../brand/brand-lint";
import { applyBrand, brandRootBlock, extractAudio, tint } from "./build-reel";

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
