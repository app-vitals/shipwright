/**
 * What a reviewer is told: the review contract's inputs and nothing else. See
 * plugins/shipwright/references/methodology-contracts/review.md.
 */
import type { ReviewInputPaths } from "../../plugins/shipwright/scripts/build-review-inputs.ts";

/** The contract's default policy thresholds. */
export const MIN_CONFIDENCE = 75;
const MAX_FINDINGS = 5;

/** As live review does, a retry is reminded of the schema, not of its answer. */
const REMINDER =
  "Reminder: answer with a single JSON object with the fields summary, findings, strengths, " +
  "recommendation (APPROVE or COMMENT) and recommendation_reason. Each finding has title, file, " +
  "line (integer or null), severity (critical, important or suggestion), confidence (0-100), " +
  "category, description and suggestion (string or null).";

export function reviewerPrompt(
  { title, description }: { title: string; description: string },
  paths: Pick<ReviewInputPaths, "diffPath" | "filesPath" | "claudeMdPath">,
  { retry = false } = {},
): string {
  const inputs = [
    // As JSON, so that a description's own lines cannot pass for inputs.
    `PR metadata: ${JSON.stringify({ title, description })}`,
    `diffPath: ${paths.diffPath}`,
    `filesPath: ${paths.filesPath}`,
    `claudeMdPath: ${paths.claudeMdPath}`,
    `min_confidence: ${MIN_CONFIDENCE}`,
    `max_findings: ${MAX_FINDINGS}`,
  ].join("\n");
  return retry ? `${inputs}\n\n${REMINDER}` : inputs;
}
