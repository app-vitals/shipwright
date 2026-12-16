/**
 * task-store/src/human-friction.ts
 * Validation of the human-friction fields on a PR write (quality recording
 * 6.3). The three counts and the recorded-at time are accepted together or not
 * at all; a missing field is never stored or read as 0.
 */

export const HUMAN_FRICTION_COUNT_FIELDS = [
  "humanReviewComments",
  "humanChangeRequests",
  "approvalsDismissed",
] as const;

export const HUMAN_FRICTION_FIELDS = [
  ...HUMAN_FRICTION_COUNT_FIELDS,
  "humanFrictionRecordedAt",
] as const;

/**
 * Returns a 400 message for a body that carries some-but-not-all of the four
 * fields, a bad count, or a bad time; null when the body carries none of them
 * (null counts as absent) or all four validly.
 */
export function humanFrictionInputError(
  body: Record<string, unknown>,
): string | null {
  const supplied = HUMAN_FRICTION_FIELDS.filter(
    (key) => body[key] !== undefined && body[key] !== null,
  );
  if (supplied.length === 0) return null;
  if (supplied.length < HUMAN_FRICTION_FIELDS.length) {
    const missing = HUMAN_FRICTION_FIELDS.filter((k) => !supplied.includes(k));
    return `${HUMAN_FRICTION_FIELDS.join(", ")} must be provided together; missing: ${missing.join(", ")}`;
  }
  for (const key of HUMAN_FRICTION_COUNT_FIELDS) {
    const value = body[key];
    if (!Number.isInteger(value) || (value as number) < 0) {
      return `${key} must be a non-negative integer`;
    }
  }
  const at = body.humanFrictionRecordedAt;
  if (
    typeof at !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T/.test(at) ||
    Number.isNaN(Date.parse(at))
  ) {
    return "humanFrictionRecordedAt must be an ISO 8601 timestamp";
  }
  return null;
}
