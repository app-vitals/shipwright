import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowedHexes, lintBrand } from "../brand/brand-lint";
import tokens from "../brand/tokens.json";
import {
  addNarration,
  applyBrand,
  applyBrandStyles,
  applyLogo,
  brandRootBlock,
  deckParts,
  durationLabel,
  FONT_LINKS,
  logoLockup,
  readStamp,
  reelStamp,
  staleReels,
  stampReel,
  tint,
} from "./build-reel";
import type { VoiceConfig } from "./reel-voice";

const VOICE: VoiceConfig = {
  engine: "kokoro-onnx",
  voice: "af_test",
  lang: "en-us",
  speed: 1,
  model: { url: "https://example.test/model.onnx", sha256: "a".repeat(64) },
  voices: { url: "https://example.test/voices.bin", sha256: "b".repeat(64) },
};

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

describe("deckParts", () => {
  test("lists a slide's detail layer before the slide, as the built reel does", () => {
    expect(
      deckParts({
        slides: [
          { narration: "one" },
          { narration: "two", detail: { narration: "two, in depth" } },
        ],
      }),
    ).toEqual([
      { role: "main", narration: "one" },
      { role: "detail", narration: "two, in depth" },
      { role: "main", narration: "two" },
    ]);
  });
});

describe("durationLabel", () => {
  test("rounds to seconds, one minute, then whole minutes", () => {
    expect(durationLabel(3)).toBe("about 5 seconds");
    expect(durationLabel(42)).toBe("about 40 seconds");
    expect(durationLabel(70)).toBe("about 1 minute");
    expect(durationLabel(200)).toBe("about 3 minutes");
  });
});

describe("addNarration", () => {
  const reel = [
    '<div class="meta">2 slides &middot; about 9 minutes</div>',
    '<p class="narration" data-part="main" data-seconds="1.00">One &amp; only.</p>',
    '<p class="narration" data-part="detail" data-seconds="2.00">Deeper.</p>',
    '<p class="narration" data-part="main" data-seconds="3.00">Two.</p>',
    "<script>var audio = find('audio[data-part]'); // the <audio> element</script>",
  ].join("\n");
  const clips = [
    { role: "main", seconds: 61.234 },
    { role: "detail", seconds: 30 },
    { role: "main", seconds: 59 },
  ] as const;

  test("gives each part its clip, in document order, with its real length", () => {
    const html = addNarration(reel, "my-reel", clips);
    expect(html).toContain(
      '<p class="narration" data-part="main" data-seconds="61.23">One &amp; only.</p>\n<audio data-part="main" preload="none" src="my-reel/01.m4a"></audio>',
    );
    expect(html).toContain(
      'data-seconds="30.00">Deeper.</p>\n<audio data-part="detail" preload="none" src="my-reel/02.m4a"></audio>',
    );
    expect(html).toContain('src="my-reel/03.m4a"');
    expect(html).not.toContain("base64");
  });

  test("the start screen shows the length of the main narration only", () => {
    expect(addNarration(reel, "my-reel", clips)).toContain(
      '<div class="meta">2 slides &middot; about 2 minutes</div>',
    );
  });

  test("fails loudly when the clips do not match the reel's parts", () => {
    expect(() => addNarration(reel, "my-reel", clips.slice(0, 2))).toThrow(
      /do not match/,
    );
    expect(() =>
      addNarration(reel, "my-reel", [...clips, { role: "main", seconds: 1 }]),
    ).toThrow(/do not match/);
    expect(() =>
      addNarration(reel, "my-reel", [
        clips[0],
        { role: "main", seconds: 30 },
        clips[2],
      ]),
    ).toThrow(/do not match/);
  });

  test("fails loudly on a reel that already has audio or no length line", () => {
    const voiced = `${reel}\n<audio data-part="main" src="x.m4a"></audio>`;
    expect(() => addNarration(voiced, "my-reel", clips)).toThrow(
      /already carries audio/,
    );
    const noMeta = reel.replace('class="meta"', 'class="other"');
    expect(() => addNarration(noMeta, "my-reel", clips)).toThrow(/length/);
  });
});

describe("reel stamp", () => {
  const deck = '{"title":"T","slides":[{"narration":"one"}]}';

  test("ignores how the deck file is laid out", () => {
    const spaced =
      '{\n  "title": "T",\n  "slides": [ { "narration": "one" } ]\n}\n';
    expect(reelStamp(spaced, VOICE)).toBe(reelStamp(deck, VOICE));
    expect(reelStamp(deck, VOICE)).toMatch(/^[0-9a-f]{64}$/);
  });

  test("changes with the deck's words and with the voice", () => {
    const stamp = reelStamp(deck, VOICE);
    expect(reelStamp(deck.replace("one", "two"), VOICE)).not.toBe(stamp);
    expect(reelStamp(deck, { ...VOICE, voice: "af_other" })).not.toBe(stamp);
    expect(reelStamp(deck, { ...VOICE, speed: 1.1 })).not.toBe(stamp);
  });

  test("is written to the reel's head and read back", () => {
    const stamp = reelStamp(deck, VOICE);
    const html = stampReel(
      "<head><title>T</title>\n</head><body></body>",
      stamp,
    );
    expect(html).toContain(
      `<meta name="reel-source" content="${stamp}" />\n</head>`,
    );
    expect(readStamp(html)).toBe(stamp);
    expect(readStamp("<head></head>")).toBeNull();
  });

  test("fails loudly on a bad stamp, a missing head or a second stamp", () => {
    const stamp = reelStamp(deck, VOICE);
    expect(() => stampReel("<head></head>", "not-a-hash")).toThrow();
    expect(() => stampReel("<body></body>", stamp)).toThrow();
    expect(() => stampReel(stampReel("<head></head>", stamp), stamp)).toThrow();
  });
});

describe("staleReels", () => {
  test("lists reels that are unbuilt or built from another source or voice", () => {
    const site = mkdtempSync(join(tmpdir(), "reels-test-"));
    try {
      mkdirSync(join(site, "reels"));
      mkdirSync(join(site, "public", "reels"), { recursive: true });
      const deck = (words: string) => `{"slides":[{"narration":"${words}"}]}`;
      const built = (name: string, deckJson: string, voice = VOICE) =>
        writeFileSync(
          join(site, "public", "reels", `${name}.sizzle.html`),
          stampReel("<head></head>", reelStamp(deckJson, voice)),
        );
      for (const name of [
        "current",
        "edited",
        "revoiced",
        "unbuilt",
        "unstamped",
      ]) {
        writeFileSync(join(site, "reels", `${name}.sizzle.json`), deck(name));
      }
      writeFileSync(join(site, "reels", "voice.json"), "{}");
      built("current", deck("current"));
      built("edited", deck("the words before the edit"));
      built("revoiced", deck("revoiced"), { ...VOICE, voice: "af_other" });
      writeFileSync(
        join(site, "public", "reels", "unstamped.sizzle.html"),
        "<head></head>",
      );
      expect(staleReels(site, VOICE)).toEqual([
        "edited",
        "revoiced",
        "unbuilt",
        "unstamped",
      ]);
    } finally {
      rmSync(site, { recursive: true, force: true });
    }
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
