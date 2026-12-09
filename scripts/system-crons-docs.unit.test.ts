/**
 * scripts/system-crons-docs.unit.test.ts
 *
 * Drift guard (SCU-2.2) between three things that must agree:
 *   - DEFAULT_SYSTEM_CRONS (task-store) — the seeded cron ids
 *   - SYSTEM_CRON_DOCS (admin catalogue) — summary + docsAnchor per id
 *   - site/src/content/docs/system-crons.mdx — one <h2 id> section per cron,
 *     whose first paragraph is the catalogue summary verbatim
 *
 * `checkSystemCronDocs` is pure so each failure mode is demonstrated with a
 * fixture below. Lives at the repo root because site/** is excluded from the
 * root `bun test` scan.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  SYSTEM_CRON_DOCS,
  SYSTEM_CRON_LEVEL_DOCS,
} from "../plugins/shipwright/scripts/system-cron-text";
import { DEFAULT_SYSTEM_CRONS } from "../task-store/src/system-cron-service";
import {
  checkSectionDrift,
  parseSections,
  type Section,
  sentenceCount,
} from "./docs-drift-checker";

const PAGE_PATH = join(
  import.meta.dirname,
  "..",
  "site",
  "src",
  "content",
  "docs",
  "system-crons.mdx",
);

/** Returns a list of human-readable drift problems; empty when in sync. */
export function checkSystemCronDocs(
  cronIds: readonly string[],
  catalogue: Readonly<Record<string, { summary: string; docsAnchor: string }>>,
  sections: readonly Section[],
): string[] {
  const normalised = Object.fromEntries(
    Object.entries(catalogue).map(([id, d]) => [
      id,
      { summary: d.summary, anchor: d.docsAnchor },
    ]),
  );
  const problems = checkSectionDrift(cronIds, normalised, sections, {
    noEntry: (id) => `cron '${id}' has no catalogue entry`,
    noSection: (id, anchor) => `cron '${id}' has no page section '#${anchor}'`,
    summaryDiffers: (_id, anchor) =>
      `section '#${anchor}' first paragraph differs from catalogue summary`,
  });
  const ids = new Set(cronIds);
  for (const id of Object.keys(catalogue)) {
    if (!ids.has(id))
      problems.push(`catalogue entry '${id}' matches no default cron`);
  }
  for (const s of sections) {
    if (!ids.has(s.anchor))
      problems.push(`page anchor '#${s.anchor}' matches no cron id`);
  }
  return problems;
}

/** Matches a per-level anchor: `<cron-id>-level-<n>`. */
const LEVEL_ANCHOR = /^.+-level-\d+$/;

/**
 * Per-level drift: every level description in the shared module must appear
 * as the first paragraph of an `<h3 id="<cron-id>-level-<n>">` section, and
 * every level anchor on the page must belong to a cron and level.
 */
export function checkLevelDocs(
  levelDocs: Readonly<
    Record<
      string,
      Readonly<Record<string, { description: string; docsAnchor: string }>>
    >
  >,
  levelSections: readonly Section[],
): string[] {
  const problems: string[] = [];
  const byAnchor = new Map(levelSections.map((s) => [s.anchor, s]));
  const expected = new Set<string>();
  for (const row of Object.values(levelDocs)) {
    for (const { description, docsAnchor } of Object.values(row)) {
      expected.add(docsAnchor);
      const section = byAnchor.get(docsAnchor);
      if (!section)
        problems.push(
          `level section '#${docsAnchor}' is missing from the page`,
        );
      else if (section.firstParagraph !== description)
        problems.push(
          `level section '#${docsAnchor}' first paragraph differs from the shared description`,
        );
    }
  }
  for (const s of levelSections) {
    if (LEVEL_ANCHOR.test(s.anchor) && !expected.has(s.anchor))
      problems.push(`page anchor '#${s.anchor}' matches no cron and level`);
  }
  return problems;
}

describe("system crons docs page", () => {
  const cronIds = DEFAULT_SYSTEM_CRONS.map((c) => c.id);
  const sections = parseSections(readFileSync(PAGE_PATH, "utf8"));

  test("catalogue docsAnchor equals the cron id", () => {
    for (const [id, doc] of Object.entries(SYSTEM_CRON_DOCS)) {
      expect(doc.docsAnchor).toBe(id);
      // The standard: one or two sentences in the tooltip itself.
      expect(sentenceCount(doc.summary)).toBeLessThanOrEqual(2);
    }
  });

  test("real page is in sync with DEFAULT_SYSTEM_CRONS and the catalogue", () => {
    expect(sections.length).toBeGreaterThan(0);
    expect(checkSystemCronDocs(cronIds, SYSTEM_CRON_DOCS, sections)).toEqual(
      [],
    );
  });
});

describe("system crons docs page per-level sections", () => {
  test("real page matches every per-level description", () => {
    const levelSections = parseSections(readFileSync(PAGE_PATH, "utf8"), 3);
    expect(checkLevelDocs(SYSTEM_CRON_LEVEL_DOCS, levelSections)).toEqual([]);
  });
});

describe("checkLevelDocs drift detection (fixtures)", () => {
  const levels = {
    a: { "1": { description: "Checks A1.", docsAnchor: "a-level-1" } },
  };
  const good: Section[] = [
    { anchor: "a-level-1", firstParagraph: "Checks A1." },
  ];

  test("in-sync fixture passes", () => {
    expect(checkLevelDocs(levels, good)).toEqual([]);
  });

  test("differing description fails naming the anchor", () => {
    expect(
      checkLevelDocs(levels, [
        { anchor: "a-level-1", firstParagraph: "Other." },
      ]),
    ).toEqual([
      "level section '#a-level-1' first paragraph differs from the shared description",
    ]);
  });

  test("missing level sub-section fails naming the anchor", () => {
    expect(checkLevelDocs(levels, [])).toEqual([
      "level section '#a-level-1' is missing from the page",
    ]);
  });

  test("stray level anchor fails naming the anchor", () => {
    const extra = [...good, { anchor: "ghost-level-2", firstParagraph: "x" }];
    expect(checkLevelDocs(levels, extra)).toEqual([
      "page anchor '#ghost-level-2' matches no cron and level",
    ]);
  });
});

describe("checkSystemCronDocs drift detection (fixtures)", () => {
  const cat = { a: { summary: "Does A.", docsAnchor: "a" } };
  const good: Section[] = [{ anchor: "a", firstParagraph: "Does A." }];

  test("in-sync fixture passes", () => {
    expect(checkSystemCronDocs(["a"], cat, good)).toEqual([]);
  });

  test("default cron id with no catalogue entry fails", () => {
    expect(checkSystemCronDocs(["a", "b"], cat, good)).toContain(
      "cron 'b' has no catalogue entry",
    );
  });

  test("catalogued cron with no page section fails", () => {
    expect(checkSystemCronDocs(["a"], cat, [])).toContain(
      "cron 'a' has no page section '#a'",
    );
  });

  test("page anchor matching no cron id fails", () => {
    const extra = [...good, { anchor: "ghost", firstParagraph: "x" }];
    expect(checkSystemCronDocs(["a"], cat, extra)).toContain(
      "page anchor '#ghost' matches no cron id",
    );
  });

  test("section first paragraph differing from the summary fails", () => {
    const drifted = [{ anchor: "a", firstParagraph: "Does something else." }];
    expect(checkSystemCronDocs(["a"], cat, drifted)).toContain(
      "section '#a' first paragraph differs from catalogue summary",
    );
  });
});
