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

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { SYSTEM_CRON_DOCS } from "../admin/src/coding/system-cron-docs";
import { DEFAULT_SYSTEM_CRONS } from "../task-store/src/system-cron-service";

const PAGE_PATH = join(
  import.meta.dirname,
  "..",
  "site",
  "src",
  "content",
  "docs",
  "system-crons.mdx",
);

interface Section {
  anchor: string;
  firstParagraph: string;
}

/** Split the page into `<h2 id="...">` sections with their first paragraph. */
export function parseSections(mdx: string): Section[] {
  const body = mdx.replace(/^---\n[\s\S]*?\n---\n/, "");
  const parts = body.split(/^<h2 id="([^"]+)">.*<\/h2>\s*$/m);
  const sections: Section[] = [];
  for (let i = 1; i < parts.length; i += 2) {
    const firstParagraph = (parts[i + 1] ?? "")
      .trim()
      .split(/\n\s*\n/)[0]
      .replace(/\s*\n\s*/g, " ")
      .trim();
    sections.push({ anchor: parts[i], firstParagraph });
  }
  return sections;
}

/** Returns a list of human-readable drift problems; empty when in sync. */
export function checkSystemCronDocs(
  cronIds: readonly string[],
  catalogue: Readonly<Record<string, { summary: string; docsAnchor: string }>>,
  sections: readonly Section[],
): string[] {
  const problems: string[] = [];
  const anchors = new Map(sections.map((s) => [s.anchor, s]));
  const ids = new Set(cronIds);

  for (const id of cronIds) {
    if (!Object.hasOwn(catalogue, id)) {
      problems.push(`cron '${id}' has no catalogue entry`);
      continue;
    }
    const { summary, docsAnchor } = catalogue[id];
    const section = anchors.get(docsAnchor);
    if (!section) {
      problems.push(`cron '${id}' has no page section '#${docsAnchor}'`);
    } else if (section.firstParagraph !== summary) {
      problems.push(
        `section '#${docsAnchor}' first paragraph differs from catalogue summary`,
      );
    }
  }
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

describe("system crons docs page", () => {
  const cronIds = DEFAULT_SYSTEM_CRONS.map((c) => c.id);
  const sections = parseSections(readFileSync(PAGE_PATH, "utf8"));

  test("catalogue docsAnchor equals the cron id", () => {
    for (const [id, doc] of Object.entries(SYSTEM_CRON_DOCS)) {
      expect(doc.docsAnchor).toBe(id);
    }
  });

  test("real page is in sync with DEFAULT_SYSTEM_CRONS and the catalogue", () => {
    expect(sections.length).toBeGreaterThan(0);
    expect(checkSystemCronDocs(cronIds, SYSTEM_CRON_DOCS, sections)).toEqual(
      [],
    );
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
