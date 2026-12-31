/**
 * scripts/docs-drift-checker.ts
 *
 * Shared drift checker for "catalogue <-> docs page" guards. A page is split
 * into anchored sections (`<hN id="...">`); each section's first paragraph must
 * equal the catalogue summary verbatim. Pure functions so every failure mode
 * can be shown with a fixture. Lives at the repo root because site/** is
 * excluded from the root `bun test` scan; the page is only ever read as text.
 */

export interface Section {
  anchor: string;
  firstParagraph: string;
}

export interface CatalogueEntry {
  summary: string;
}

/** Human-readable problem text for each failure mode; callers supply the wording. */
export interface DriftMessages {
  noEntry(id: string): string;
  noSection(id: string, anchor: string): string;
  summaryDiffers(id: string, anchor: string): string;
}

/** Split the page into `<hN id="...">` sections (default h2) with their first paragraph. */
export function parseSections(mdx: string, level = 2): Section[] {
  const body = mdx.replace(/^---\n[\s\S]*?\n---\n/, "");
  const parts = body.split(
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- level is a number chosen by callers in this repo, never text from the page being parsed
    new RegExp(`^<h${level} id="([^"]+)">.*<\\/h${level}>\\s*$`, "m"),
  );
  const sections: Section[] = [];
  for (let i = 1; i < parts.length; i += 2) {
    const firstParagraph = (parts[i + 1] ?? "")
      .trim()
      // Stop at the next heading of any kind so a trailing group heading is not absorbed.
      .split(/\n\s*\n/)[0]
      .replace(/\s*\n\s*/g, " ")
      .trim();
    sections.push({ anchor: parts[i], firstParagraph });
  }
  return sections;
}

/**
 * For every id: it needs a catalogue entry, a page section at the entry's
 * anchor, and an identical first paragraph. Returns problems; empty when in sync.
 */
export function checkSectionDrift(
  ids: Iterable<string>,
  catalogue: Readonly<Record<string, CatalogueEntry & { anchor: string }>>,
  sections: readonly Section[],
  messages: DriftMessages,
): string[] {
  const problems: string[] = [];
  const byAnchor = new Map(sections.map((s) => [s.anchor, s]));
  for (const id of ids) {
    if (!Object.hasOwn(catalogue, id)) {
      problems.push(messages.noEntry(id));
      continue;
    }
    const { summary, anchor } = catalogue[id];
    const section = byAnchor.get(anchor);
    if (!section) problems.push(messages.noSection(id, anchor));
    else if (section.firstParagraph !== summary)
      problems.push(messages.summaryDiffers(id, anchor));
  }
  return problems;
}

/**
 * Number of sentences in a tooltip summary, counted by terminal punctuation
 * followed by a space or the end. Text with no terminal punctuation is one.
 */
export function sentenceCount(text: string): number {
  const matches = text.trim().match(/[^.!?]+[.!?]+(?=\s|$)/g);
  return matches ? matches.length : text.trim() ? 1 : 0;
}
