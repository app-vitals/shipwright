/**
 * The location half of matching a finding to a label: the same file, and a line
 * within a fixed window of the label's range. Whether the finding describes the
 * labeled defect is the judge's question. No I/O.
 */
import type { Label } from "./format.ts";

/** As live review's duplicate merge: references/review/multi-reviewer.md. */
export const LINE_WINDOW = 3;

/** A repository path without a leading "./". */
export const repoPath = (file: string) => file.replace(/^(\.\/)+/, "");

/** A finding with no line matches on the file alone. */
export function matchesLocation(
  finding: { file: string; line: number | null },
  label: Pick<Label, "file" | "lines">,
): boolean {
  if (repoPath(finding.file) !== repoPath(label.file)) return false;
  if (finding.line === null) return true;
  const { start, end } = label.lines;
  return (
    finding.line >= start - LINE_WINDOW && finding.line <= end + LINE_WINDOW
  );
}
