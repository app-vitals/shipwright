/**
 * scripts/reels.unit.test.ts
 *
 * The scripted half of the reel standard (see .claude/skills/feature-help).
 * For every deck source under site/reels/ it checks, with no judgment involved:
 *   - the reel is built, with its narration as audio files beside it
 *   - it carries the brand: logo lockup, green accent, display font
 *   - it runs five minutes or less with every detail layer opened
 *   - its slide count and narration lengths are within the format's limits
 *   - it uses none of the banned phrases in site/reels/tone-rules.json
 *   - it was built from the deck source and voice as they are now
 *   - a docs page embeds it
 * Lists are read from disk, so a new reel needs no change here. Lives at the
 * repo root because site/** is excluded from the root `bun test` scan.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  m4aSeconds,
  MAX_REEL_SECONDS,
  readStamp,
  reelStamp,
} from "../site/scripts/build-reel";
import { parseVoiceConfig } from "../site/scripts/reel-voice";

const SITE = join(import.meta.dirname, "..", "site");
const DECK_DIR = join(SITE, "reels");
const BUILT_DIR = join(SITE, "public", "reels");
const DOCS_DIR = join(SITE, "src", "content", "docs");
const MAX_SLIDES = 10;
const MAX_NARRATION_WORDS = 80;
const MAX_DETAIL_NARRATION_WORDS = 160;

interface Part {
  title?: string;
  html: string | string[];
  narration: string;
}
interface Deck {
  title: string;
  subtitle?: string;
  slides: Array<Part & { id?: string; detail?: Part }>;
}

const names = readdirSync(DECK_DIR)
  .filter((file) => file.endsWith(".sizzle.json"))
  .map((file) => file.replace(/\.sizzle\.json$/, ""))
  .sort();
const deckOf = (name: string): Deck =>
  JSON.parse(readFileSync(join(DECK_DIR, `${name}.sizzle.json`), "utf8"));
const words = (text: string) => (text.match(/\S+/g) ?? []).length;
const flat = (html: string | string[]) =>
  Array.isArray(html) ? html.join("\n") : html;

/** Every word a viewer reads or hears in a deck, as one lowercased string. */
export function deckText(deck: Deck): string {
  const parts = [deck.title, deck.subtitle ?? ""];
  for (const slide of deck.slides) {
    parts.push(slide.title ?? "", flat(slide.html), slide.narration);
    if (slide.detail) {
      parts.push(
        slide.detail.title ?? "",
        flat(slide.detail.html),
        slide.detail.narration,
      );
    }
  }
  return parts.join("\n").toLowerCase();
}

/** Banned phrases found in `text`; empty when the text is clean. */
export function bannedPhrasesIn(
  text: string,
  banned: readonly string[],
): string[] {
  const lower = text.toLowerCase();
  return banned.filter((phrase) => lower.includes(phrase.toLowerCase()));
}

const tone = JSON.parse(
  readFileSync(join(DECK_DIR, "tone-rules.json"), "utf8"),
) as { bannedPhrases: string[] };

const voice = parseVoiceConfig(
  readFileSync(join(DECK_DIR, "voice.json"), "utf8"),
);

const embedded = new Set(
  readdirSync(DOCS_DIR)
    .filter((file) => file.endsWith(".mdx"))
    .flatMap((file) =>
      [
        ...readFileSync(join(DOCS_DIR, file), "utf8").matchAll(
          /<Reel\s+name="([^"]+)"/g,
        ),
      ].map((m) => m[1] as string),
    ),
);

describe("reel standard", () => {
  test("there is at least one reel and every name is kebab-case", () => {
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
  });

  test("every embedded reel has a deck source", () => {
    expect([...embedded].filter((name) => !names.includes(name))).toEqual([]);
  });

  for (const name of names) {
    describe(name, () => {
      const deck = deckOf(name);
      const builtPath = join(BUILT_DIR, `${name}.sizzle.html`);

      test("is embedded in a docs page", () => {
        expect(embedded.has(name)).toBe(true);
      });

      test("is built, branded, and keeps its narration in audio files", () => {
        expect(existsSync(builtPath)).toBe(true);
        const html = readFileSync(builtPath, "utf8");
        expect(html).toContain(deck.title);
        expect(html.split('class="sw-lockup"').length - 1).toBe(2);
        expect(html).toContain("--accent: #34C77B;");
        expect(html).toContain("family=Space+Grotesk");
        expect(html).not.toContain("base64,");
        const layers =
          deck.slides.length + deck.slides.filter((s) => s.detail).length;
        const clips = [...html.matchAll(/<audio\b[^>]*\ssrc="([^"]+)"/g)].map(
          (m) => m[1] as string,
        );
        expect(clips.length).toBe(layers);
        for (const clip of clips) {
          expect(existsSync(join(BUILT_DIR, clip))).toBe(true);
        }
      });

      // Fails after an edit to the deck or to voice.json until the reel is
      // rebuilt. On a pull request from a branch of this repository the Reels
      // workflow rebuilds it and commits the result; otherwise run
      // `bun scripts/build-reel.ts --stale` from site/ (see site/reels/README.md).
      test("is built from the current deck source and voice", () => {
        const source = readFileSync(
          join(DECK_DIR, `${name}.sizzle.json`),
          "utf8",
        );
        expect(readStamp(readFileSync(builtPath, "utf8"))).toBe(
          reelStamp(source, voice),
        );
      });

      test(`runs ${MAX_REEL_SECONDS} seconds or less with every detail layer`, () => {
        const dir = join(BUILT_DIR, name);
        const clips = readdirSync(dir).filter((file) => file.endsWith(".m4a"));
        const seconds = clips.map((file) =>
          m4aSeconds(new Uint8Array(readFileSync(join(dir, file)))),
        );
        // A clip that cannot be measured must fail, not count as zero seconds.
        expect(seconds.filter((s) => s <= 0)).toEqual([]);
        expect(seconds.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(
          MAX_REEL_SECONDS,
        );
      });

      test("stays within the slide and narration limits", () => {
        expect(deck.slides.length).toBeGreaterThanOrEqual(5);
        expect(deck.slides.length).toBeLessThanOrEqual(MAX_SLIDES);
        for (const slide of deck.slides) {
          expect(words(slide.narration)).toBeLessThanOrEqual(
            MAX_NARRATION_WORDS,
          );
          if (slide.detail) {
            expect(words(slide.detail.narration)).toBeLessThanOrEqual(
              MAX_DETAIL_NARRATION_WORDS,
            );
          }
        }
      });

      test("uses none of the banned phrases", () => {
        expect(bannedPhrasesIn(deckText(deck), tone.bannedPhrases)).toEqual([]);
      });
    });
  }
});

describe("reel checks (fixtures)", () => {
  test("bannedPhrasesIn finds a phrase whatever its case", () => {
    expect(
      bannedPhrasesIn("A pull request Rarely Sails Through.", [
        "rarely sails through",
        "simply put",
      ]),
    ).toEqual(["rarely sails through"]);
    expect(bannedPhrasesIn("A clean sentence.", ["simply put"])).toEqual([]);
  });

  test("deckText covers titles, slide text, narration and detail layers", () => {
    const text = deckText({
      title: "Deck",
      subtitle: "Sub",
      slides: [
        {
          title: "Slide",
          html: ["<p>Body</p>"],
          narration: "Spoken",
          detail: { title: "More", html: "<p>Deep</p>", narration: "Aside" },
        },
      ],
    });
    for (const part of [
      "deck",
      "sub",
      "slide",
      "body",
      "spoken",
      "more",
      "deep",
      "aside",
    ]) {
      expect(text).toContain(part);
    }
  });

  test("m4aSeconds reads a version 0 header and returns 0 without one", () => {
    const bytes = new Uint8Array(64);
    bytes.set([0x6d, 0x76, 0x68, 0x64], 8); // "mvhd"
    const view = new DataView(bytes.buffer);
    view.setUint32(8 + 16, 1000); // timescale
    view.setUint32(8 + 20, 12500); // duration
    expect(m4aSeconds(bytes)).toBe(12.5);
    expect(m4aSeconds(new Uint8Array(64))).toBe(0);
  });
});

describe("sentenceCount", () => {
  test("counts sentences by terminal punctuation", async () => {
    const { sentenceCount } = await import("./docs-drift-checker");
    expect(sentenceCount("One sentence.")).toBe(1);
    expect(sentenceCount("First: with a colon, and a list. Second one!")).toBe(
      2,
    );
    expect(sentenceCount("No full stop")).toBe(1);
    expect(sentenceCount("  ")).toBe(0);
    expect(sentenceCount("Uses v1.2 of the API. Then stops.")).toBe(2);
  });
});
