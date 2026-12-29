/** In-memory set files shared by the benchmark tests. */
import { contentHash } from "./hash.ts";
import type { SetEntry } from "./format.ts";

const sha = (c: string) => c.repeat(40);
export const bytes = (value: unknown) =>
  new TextEncoder().encode(
    typeof value === "string" ? value : JSON.stringify(value),
  );

export const defectCase = () => ({
  id: "case-001",
  repo: "https://example.com/org/repo.git",
  head: { commit: sha("a") } as Record<string, unknown>,
  base: { commit: sha("b") } as Record<string, unknown>,
  kind: "defect",
  headDate: "2026-01-02T00:00:00Z",
  title: "Change src/a.ts",
  description: "",
  origin: { set: "made-up", bugId: "1" },
  provenance: { derivation: "written by hand", toolVersion: "1.0.0" },
  labels: [
    {
      file: "src/a.ts",
      lines: { start: 2, end: 3 },
      description: "The loop reads one item past the end.",
      category: "bug",
      areas: ["logic"],
      evidence: { fixCommit: sha("c") },
    },
  ],
});

export const cleanCase = () => {
  const { labels: _labels, ...rest } = defectCase();
  return {
    ...rest,
    id: "case-002",
    kind: "clean",
    cleanReason: "The change is a reviewed fix.",
  };
};

export const setFile = (contentHashValue: string) => ({
  id: "demo",
  version: "1",
  description: "A made-up set.",
  purpose: "proof-of-concept",
  titles: "generated",
  sources: [{ name: "made-up", license: "MIT" }],
  contentHash: contentHashValue,
});

/** A set directory's entries, with the hash of the given case files. */
export function entries(
  cases: Record<string, unknown>,
  set: Record<string, unknown> = {},
): SetEntry[] {
  const files = Object.entries(cases).map(([name, value]) => ({
    name,
    bytes: bytes(value),
  }));
  return [
    {
      name: "set.json",
      bytes: bytes({ ...setFile(contentHash(files)), ...set }),
    },
    ...files,
  ];
}
