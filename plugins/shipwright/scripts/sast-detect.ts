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
 * Decide from CI workflow text (all workflow files concatenated is fine)
 * whether CI runs a recognised SAST tool AND uploads a named SARIF artifact.
 */
export function detectSastInCi(workflowText: string): boolean {
  const text = stripComments(workflowText);
  const lower = text.toLowerCase();
  if (!RECOGNISED_SAST_TOOLS.some((t) => lower.includes(t))) return false;
  return uploadsNamedSarifArtifact(text.split("\n"));
}
