/**
 * scripts/loop-cron-docs.unit.test.ts
 *
 * Drift guard between three things that must agree:
 *   - CODING_SPECIALTY_DEFAULTS (admin) — the agent's seeded cron names
 *   - LOOP_CRON_DOCS (admin catalogue) — tooltip summary + docsAnchor per name
 *   - site/src/content/docs/cron-jobs.mdx — one <h3 id> section per catalogue
 *     entry, whose first paragraph is the catalogue summary verbatim
 *
 * Every seeded cron must have an entry: a new cron added to the defaults fails
 * here until it has a tooltip summary, a docs section and (where the section
 * embeds one) a reel. Lives at the repo root because site/** is excluded from
 * the root `bun test` scan.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CODING_SPECIALTY_DEFAULTS } from "../admin/src/coding/coding-specialty-defaults";
import {
  LOOP_CRON_DOCS,
  LOOP_CRON_DOCS_URL,
  loopCronDocs,
  loopCronHelp,
} from "../admin/src/coding/loop-cron-docs";
import {
  checkSectionDrift,
  parseSections,
  type Section,
  sentenceCount,
} from "./docs-drift-checker";

const SITE_DIR = join(import.meta.dirname, "..", "site");
const PAGE_PATH = join(SITE_DIR, "src", "content", "docs", "cron-jobs.mdx");
const SECTION_LEVEL = 3;

/** Returns a list of human-readable drift problems; empty when in sync. */
export function checkLoopCronDocs(
  cronNames: readonly string[],
  catalogue: Readonly<Record<string, { summary: string; docsAnchor: string }>>,
  sections: readonly Section[],
): string[] {
  const normalised = Object.fromEntries(
    Object.entries(catalogue).map(([name, d]) => [
      name,
      { summary: d.summary, anchor: d.docsAnchor },
    ]),
  );
  const problems = checkSectionDrift(
    Object.keys(catalogue),
    normalised,
    sections,
    {
      noEntry: (name) => `cron '${name}' has no catalogue entry`,
      noSection: (name, anchor) =>
        `cron '${name}' has no page section '#${anchor}'`,
      summaryDiffers: (_name, anchor) =>
        `section '#${anchor}' first paragraph differs from catalogue summary`,
    },
  );
  const names = new Set(cronNames);
  for (const name of cronNames) {
    if (!Object.hasOwn(catalogue, name))
      problems.push(`seeded cron '${name}' has no catalogue entry`);
  }
  for (const name of Object.keys(catalogue)) {
    if (!names.has(name))
      problems.push(`catalogue entry '${name}' matches no seeded cron`);
  }
  for (const s of sections) {
    if (!Object.hasOwn(catalogue, s.anchor))
      problems.push(`page anchor '#${s.anchor}' has no catalogue entry`);
  }
  return problems;
}

describe("loop cron catalogue shape", () => {
  test("every summary is non-empty, <=280 chars, and anchor equals name", () => {
    for (const [name, doc] of Object.entries(LOOP_CRON_DOCS)) {
      expect(doc.summary.length).toBeGreaterThan(0);
      expect(doc.summary.length).toBeLessThanOrEqual(280);
      // The standard: one or two sentences in the tooltip itself.
      expect(sentenceCount(doc.summary)).toBeLessThanOrEqual(2);
      expect(doc.docsAnchor).toBe(name);
    }
  });

  test("unknown names and prototype keys return nothing", () => {
    expect(loopCronDocs("no-such-cron")).toBeUndefined();
    expect(loopCronDocs("constructor")).toBeUndefined();
    expect(loopCronHelp("__proto__")).toBeUndefined();
  });

  test("help links to the cron's own section of the docs page", () => {
    expect(loopCronHelp("shipwright-dev-task")).toEqual({
      summary: LOOP_CRON_DOCS["shipwright-dev-task"].summary,
      docsHref: `${LOOP_CRON_DOCS_URL}#shipwright-dev-task`,
    });
    expect(LOOP_CRON_DOCS_URL).toBe(
      "https://shipwrightharness.com/docs/cron-jobs/",
    );
  });
});

describe("cron defaults carry the catalogue help", () => {
  test("each seeded cron has help exactly when the catalogue has an entry", () => {
    for (const cron of CODING_SPECIALTY_DEFAULTS.crons ?? []) {
      expect(cron.help).toEqual(loopCronHelp(cron.name));
    }
  });
});

describe("real cron-jobs page", () => {
  const cronNames = (CODING_SPECIALTY_DEFAULTS.crons ?? []).map((c) => c.name);
  const page = readFileSync(PAGE_PATH, "utf8");
  const sections = parseSections(page, SECTION_LEVEL);

  test("page is in sync with the seeded crons and the catalogue", () => {
    expect(sections.length).toBeGreaterThan(0);
    expect(checkLoopCronDocs(cronNames, LOOP_CRON_DOCS, sections)).toEqual([]);
  });

  test("every reel a section embeds exists with its source", () => {
    const reels = [...page.matchAll(/<Reel\s+name="([^"]+)"/g)].map(
      (m) => m[1] as string,
    );
    expect(reels.length).toBeGreaterThan(0);
    for (const name of reels) {
      const built = join(SITE_DIR, "public", "reels", `${name}.sizzle.html`);
      const source = join(SITE_DIR, "reels", `${name}.sizzle.json`);
      const html = readFileSync(built, "utf8");
      expect(html).toContain("<html");
      // Every reel carries the Shipwright Harness logo: top bar and start screen.
      expect(html.split('class="sw-lockup"').length - 1).toBe(2);
      expect(html).toContain('src="/shipwright-icon.svg"');
      // Brand rules: green accent (never the support blue) and the display font.
      expect(html).toContain("--accent: #34C77B;");
      expect(html).toContain("family=Space+Grotesk");
      // Narration lives in files beside the reel, never as embedded base64.
      expect(html).not.toContain("base64,");
      const clips = [...html.matchAll(/<audio\b[^>]*\ssrc="([^"]+)"/g)].map(
        (m) => m[1] as string,
      );
      expect(clips.length).toBeGreaterThan(0);
      for (const clip of clips) {
        expect(clip.startsWith(`${name}/`)).toBe(true);
        expect(existsSync(join(SITE_DIR, "public", "reels", clip))).toBe(true);
      }
      expect(() => JSON.parse(readFileSync(source, "utf8"))).not.toThrow();
    }
  });
});

describe("checkLoopCronDocs drift detection (fixtures)", () => {
  const names = ["alpha"];
  const cat = { alpha: { summary: "Does alpha.", docsAnchor: "alpha" } };
  const good: Section[] = [{ anchor: "alpha", firstParagraph: "Does alpha." }];

  test("in-sync fixture passes", () => {
    expect(checkLoopCronDocs(names, cat, good)).toEqual([]);
  });

  test("seeded cron with no catalogue entry", () => {
    expect(checkLoopCronDocs([...names, "beta"], cat, good)).toEqual([
      "seeded cron 'beta' has no catalogue entry",
    ]);
  });

  test("catalogue entry with no page section", () => {
    expect(checkLoopCronDocs(names, cat, [])).toEqual([
      "cron 'alpha' has no page section '#alpha'",
    ]);
  });

  test("first paragraph differs from the summary", () => {
    expect(
      checkLoopCronDocs(names, cat, [
        { anchor: "alpha", firstParagraph: "Does alpha, mostly." },
      ]),
    ).toEqual([
      "section '#alpha' first paragraph differs from catalogue summary",
    ]);
  });

  test("page section with no catalogue entry", () => {
    expect(
      checkLoopCronDocs(names, cat, [
        ...good,
        { anchor: "beta", firstParagraph: "Does beta." },
      ]),
    ).toEqual(["page anchor '#beta' has no catalogue entry"]);
  });

  test("catalogue entry matching no seeded cron", () => {
    expect(
      checkLoopCronDocs(
        names,
        { ...cat, gamma: { summary: "Does gamma.", docsAnchor: "gamma" } },
        [...good, { anchor: "gamma", firstParagraph: "Does gamma." }],
      ),
    ).toEqual(["catalogue entry 'gamma' matches no seeded cron"]);
  });
});
