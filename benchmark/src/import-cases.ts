/**
 * The parts of an import that are the same for every source: reading a diff and
 * a patch, turning a fix's message into a label, and building a case. No I/O.
 */
import {
  type Case,
  generatedTitle,
  type Revision,
  SENTENCE_BREAK,
} from "./format.ts";

/** A bug as a source describes it, ready to become a case of either kind. */
export interface SourceBug {
  repo: string;
  fixCommit: string;
  /** Date of the commit both revisions are built from. */
  headDate: string;
  /** The fix's own wording: only ever used in a label. */
  message: string;
  issue?: string;
  buggy: Revision;
  fixed: Revision;
  /** The files the published patch names. */
  patchPaths: string[];
}

export interface LabelRange {
  file: string;
  start: number;
  end: number;
}

/**
 * The head lines of each changed block of a diff. A block that only removes
 * lines is anchored to the head line at the removal point: the one that follows
 * it, or the last line when it is the end of the file.
 */
export function labelRanges(diff: string): LabelRange[] {
  const ranges: LabelRange[] = [];
  let file: string | undefined;
  const lines = diff.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (line.startsWith("diff --git ")) file = undefined;
    else if (line.startsWith("+++ "))
      file = line.startsWith("+++ b/") ? line.slice(6) : undefined;
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk) continue;

    let oldLeft = Number(hunk[1] ?? 1);
    const first = Number(hunk[2]);
    let newLeft = Number(hunk[3] ?? 1);
    const last = first + newLeft - 1;
    let next = first;
    let block: { added: number[]; at: number } | undefined;
    const close = () => {
      if (block && file !== undefined && last >= first && last > 0) {
        const at = Math.min(block.at, last);
        const [start = at] = block.added;
        ranges.push({ file, start, end: block.added.at(-1) ?? at });
      }
      block = undefined;
    };
    while (oldLeft > 0 || newLeft > 0) {
      const body = lines[++i];
      if (body === undefined) break;
      if (body.startsWith("\\")) continue;
      if (body.startsWith("+")) {
        block ??= { added: [], at: next };
        block.added.push(next++);
        newLeft--;
      } else if (body.startsWith("-")) {
        block ??= { added: [], at: next };
        oldLeft--;
      } else {
        close();
        next++;
        oldLeft--;
        newLeft--;
      }
    }
    close();
  }
  return ranges;
}

const PLAIN_PATH = /^(?!\/)(?!(.*\/)?\.\.?(\/|$))[A-Za-z0-9_.$@+/-]{1,500}$/;

/**
 * The files a git patch names, sorted; null when a name is not a plain relative
 * path.
 */
export function patchPaths(patch: string): string[] | null {
  const paths = new Set<string>();
  for (const line of patch.split("\n")) {
    if (!line.startsWith("diff --git ")) continue;
    const names = /^diff --git a\/(\S+) b\/(\S+)\r?$/.exec(line);
    if (!names) return null;
    for (const path of names.slice(1) as string[]) {
      if (!PLAIN_PATH.test(path)) return null;
      paths.add(path);
    }
  }
  return [...paths].sort();
}

/** Lines that are trailers or what a repository migration added. */
const NOISE =
  /^((git-svn-id|change-id|[a-z-]+-by):|--HG--|extra :|R=|DELTA=|MOE_|Revision created by MOE)/i;
/** A credit to a person, to the end of its line. */
const CREDIT =
  /\b(thanks|(reported|contributed|submitted|suggested|patch(ed)?) by)\b.*$/i;

/**
 * The first three sentences of a commit message, without trailers, credits or
 * email addresses.
 */
export function describeFix(message: string): string {
  return message
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => !NOISE.test(line))
    .map((line) => line.replace(CREDIT, ""))
    .join(" ")
    .replace(/<?[\w.+-]+@[\w-]+(\.[\w-]+)+>?/g, "")
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim()
    .split(SENTENCE_BREAK)
    .slice(0, 3)
    .join(" ")
    .slice(0, 600);
}

const ISSUE_LINK = /^https:\/\/[^\s@?#]+$/;

export function buildCase({
  source,
  toolVersion,
  project,
  bugId,
  bug,
  kind,
  labels,
  changedFiles,
}: {
  source: { id: string; origin: string; derivation: string };
  toolVersion: string;
  project: string;
  bugId: string;
  bug: SourceBug;
  kind: Case["kind"];
  labels: LabelRange[];
  changedFiles: string[];
}): Case {
  const defect = kind === "defect";
  return {
    id: `${source.id}-${project.toLowerCase()}-${bugId}`,
    repo: bug.repo,
    head: defect ? bug.buggy : bug.fixed,
    base: defect ? bug.fixed : bug.buggy,
    kind,
    headDate: bug.headDate,
    title: generatedTitle(changedFiles),
    description: "",
    origin: { set: source.origin, bugId: `${project}-${bugId}` },
    provenance: { derivation: source.derivation, toolVersion },
    ...(defect
      ? {
          labels: labels.map(({ file, start, end }) => ({
            file,
            lines: { start, end },
            description: describeFix(bug.message),
            category: "bug",
            areas: ["logic"],
            evidence: {
              fixCommit: bug.fixCommit,
              ...(bug.issue && ISSUE_LINK.test(bug.issue)
                ? { issue: bug.issue }
                : {}),
            },
          })),
        }
      : { cleanReason: "The change is the published fix for a known bug." }),
  };
}
