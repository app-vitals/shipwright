/**
 * plugins/shipwright/scripts/sast-detect.ts
 *
 * Single source of the "does CI run SAST and publish SARIF" verdict. The
 * security patrol rule `posture-sast-scan-missing` and the readiness
 * `sast-scan-ci` detector both call `detectSastInCi`, so they cannot disagree.
 * The recognised-tool list lives only here. Pure and self-contained.
 */

/** SAST tools whose SARIF output the patrol can ingest (lowercase match). */
export const RECOGNISED_SAST_TOOLS: readonly string[] = [
  "codeql",
  "semgrep",
  "gosec",
  "bandit",
  "brakeman",
];

const stripComments = (text: string): string =>
  text
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");

const indentOf = (line: string): number =>
  line.length - line.trimStart().length;

/** True when some upload-artifact step names its artifact and ships SARIF. */
function uploadsNamedSarifArtifact(lines: string[]): boolean {
  for (let i = 0; i < lines.length; i++) {
    if (!/uses:\s*["']?actions\/upload-artifact/.test(lines[i])) continue;
    // Step start: the nearest line at or above that opens a list item.
    let start = i;
    while (start > 0 && !/^\s*-\s/.test(lines[start])) start--;
    const stepIndent = indentOf(lines[start]);
    let end = i + 1;
    while (
      end < lines.length &&
      !(/^\s*-\s/.test(lines[end]) && indentOf(lines[end]) <= stepIndent)
    )
      end++;
    const block = lines.slice(start, end);
    // `name:` inside `with:` sits at least two levels under the step dash.
    const named = block.some(
      (l) => /^\s*name:\s*\S/.test(l) && indentOf(l) >= stepIndent + 4,
    );
    if (named && block.some((l) => /sarif/i.test(l))) return true;
  }
  return false;
}

/**
 * True when some line invokes a recognised tool: a `uses:`/`run:` line or a
 * run-block continuation, never another YAML key (`name:`, `path:`,
 * `sarif_file:`), and never an `upload-sarif` step, which ships any tool's
 * SARIF (Trivy, Grype) and says nothing about SAST.
 */
function runsRecognisedTool(lines: string[]): boolean {
  const key = /^\s*(?:-\s+)?([\w-]+):/;
  return lines.some((raw) => {
    const line = raw.toLowerCase();
    const k = key.exec(line)?.[1];
    if (k && k !== "uses" && k !== "run") return false;
    if (line.includes("upload-sarif")) return false;
    return RECOGNISED_SAST_TOOLS.some((t) =>
      // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- t comes from the constant RECOGNISED_SAST_TOOLS list
      new RegExp(`(?<![\\w.-])${t}(?![\\w.])`).test(line),
    );
  });
}

/** Line that separates one workflow file's text from the next. */
export const WORKFLOW_SEPARATOR = "---";

/** True when one workflow file both runs a tool and uploads a named SARIF artifact. */
function workflowRunsSast(workflowText: string): boolean {
  const lines = stripComments(workflowText).split("\n");
  if (!runsRecognisedTool(lines)) return false;
  return uploadsNamedSarifArtifact(lines);
}

/**
 * Decide whether CI runs a recognised SAST tool AND uploads a named SARIF
 * artifact from the same workflow file. Pass one string per workflow file, or
 * one string with each file's text joined by a line holding only `---`
 * (`WORKFLOW_SEPARATOR`). True when ANY single workflow satisfies both checks,
 * so a CodeQL workflow plus a separate Trivy SARIF upload is not SAST.
 */
export function detectSastInCi(workflowText: string | string[]): boolean {
  const files = Array.isArray(workflowText)
    ? workflowText
    : workflowText.split(/^---[ \t]*$/m);
  return files.some(workflowRunsSast);
}
