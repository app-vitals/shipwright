/**
 * scripts/help-catalogue-docs.unit.test.ts
 *
 * Drift guard between the admin help catalogue and the Shipwright-group
 * sections (`<h3 id>`) of the glossary page (word-for-word). Platform-group
 * entries (`<h4 id>`), exported by @app-vitals/agent-admin, are checked for
 * existence only, so a platform wording edit cannot break the automated version
 * bump PR. The page is read as text, never imported.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HELP_CATALOGUE as PLATFORM_HELP_CATALOGUE } from "@app-vitals/agent-admin/admin-ui-help-catalogue";
import {
  HELP_CATALOGUE,
  type HelpEntry,
  lookupHelp,
} from "../admin/src/coding/help-catalogue";
import {
  checkSectionDrift,
  parseSections,
  type Section,
} from "./docs-drift-checker";

const PAGE_PATH = join(
  import.meta.dirname,
  "..",
  "site",
  "src",
  "content",
  "docs",
  "admin-console-glossary.mdx",
);

/** Returns drift problems, each naming the offending id; empty when in sync. */
export function checkHelpCatalogue(
  catalogue: Readonly<Record<string, HelpEntry>>,
  sections: readonly Section[],
): string[] {
  const ids = new Set([
    ...Object.keys(catalogue),
    ...sections.map((s) => s.anchor),
  ]);
  return checkSectionDrift(ids, catalogue, sections, {
    noEntry: (id) => `section '#${id}' has no catalogue entry`,
    noSection: (id, anchor) =>
      `catalogue entry '${id}' has no glossary section '#${anchor}'`,
    summaryDiffers: (id) =>
      `section '#${id}' first paragraph differs from the catalogue summary`,
  });
}

/** Existence-only check: every platform anchor needs a glossary section. */
export function checkPlatformAnchors(
  catalogue: Readonly<Record<string, { anchor: string }>>,
  sections: readonly Section[],
): string[] {
  const anchors = new Set(sections.map((s) => s.anchor));
  return Object.entries(catalogue)
    .filter(([, entry]) => !anchors.has(entry.anchor))
    .map(
      ([id, entry]) =>
        `platform catalogue entry '${id}' has no glossary section '#${entry.anchor}'`,
    );
}

describe("help catalogue shape", () => {
  test("every summary is non-empty, <=280 chars, and anchor equals id", () => {
    for (const [id, entry] of Object.entries(HELP_CATALOGUE)) {
      expect(entry.summary.length).toBeGreaterThan(0);
      expect(entry.summary.length).toBeLessThanOrEqual(280);
      expect(entry.anchor).toBe(id);
    }
  });

  test("unknown ids and prototype keys return nothing", () => {
    expect(lookupHelp("no-such-id")).toBeUndefined();
    expect(lookupHelp("constructor")).toBeUndefined();
    expect(lookupHelp("__proto__")).toBeUndefined();
    expect(lookupHelp("notifications")?.anchor).toBe("notifications");
  });
});

describe("real glossary page", () => {
  test("Shipwright sections are in sync with the catalogue", () => {
    const sections = parseSections(readFileSync(PAGE_PATH, "utf8"), 3);
    expect(sections.length).toBeGreaterThan(0);
    expect(checkHelpCatalogue(HELP_CATALOGUE, sections)).toEqual([]);
  });
});

describe("platform catalogue (existence only)", () => {
  test("every platform anchor has a glossary section in the real page", () => {
    const sections = parseSections(readFileSync(PAGE_PATH, "utf8"), 4);
    expect(Object.keys(PLATFORM_HELP_CATALOGUE).length).toBeGreaterThan(0);
    expect(checkPlatformAnchors(PLATFORM_HELP_CATALOGUE, sections)).toEqual([]);
  });
});

describe("checkPlatformAnchors (fixtures)", () => {
  const cat = { p: { summary: "Original.", anchor: "p" } };

  test("missing section fails, naming the id", () => {
    expect(checkPlatformAnchors(cat, [])).toEqual([
      "platform catalogue entry 'p' has no glossary section '#p'",
    ]);
  });

  test("wording differences are ignored", () => {
    const reworded = [{ anchor: "p", firstParagraph: "Totally different." }];
    expect(checkPlatformAnchors(cat, reworded)).toEqual([]);
  });
});

describe("checkHelpCatalogue drift detection (fixtures)", () => {
  const cat = { a: { summary: "Does A.", anchor: "a" } };
  const good: Section[] = [{ anchor: "a", firstParagraph: "Does A." }];

  test("in-sync fixture passes", () => {
    expect(checkHelpCatalogue(cat, good)).toEqual([]);
  });

  test("(a) catalogue entry without a glossary section fails, naming the id", () => {
    expect(checkHelpCatalogue(cat, [])).toEqual([
      "catalogue entry 'a' has no glossary section '#a'",
    ]);
  });

  test("(b) first paragraph differing from the summary fails, naming the id", () => {
    const drifted = [{ anchor: "a", firstParagraph: "Something else." }];
    expect(checkHelpCatalogue(cat, drifted)).toEqual([
      "section '#a' first paragraph differs from the catalogue summary",
    ]);
  });

  test("(c) Shipwright section without a catalogue entry fails, naming the id", () => {
    const extra = [...good, { anchor: "ghost", firstParagraph: "x" }];
    expect(checkHelpCatalogue(cat, extra)).toEqual([
      "section '#ghost' has no catalogue entry",
    ]);
  });
});

describe("parseSections level handling", () => {
  test("h3 parsing ignores h4 platform entries", () => {
    const mdx = '<h3 id="x">X</h3>\n\nFirst.\n\n<h4 id="y">Y</h4>\n\nOther.\n';
    expect(parseSections(mdx, 3)).toEqual([
      { anchor: "x", firstParagraph: "First." },
    ]);
  });
});
