export { isOrgRepo } from "@app-vitals/agent-lib/org-repo";

// Task.pr is Postgres INT4.
const PR_MAX = 2147483647;
const PR_URL_RE = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d+)\/?$/;
const PR_ACCEPTED_FORMS =
  "a positive integer, an integer string, or a github.com pull-request URL (https://github.com/<owner>/<repo>/pull/<n>)";

/**
 * Normalize a client-supplied `pr` to a positive integer (or null/undefined,
 * passed through). Task.pr is Int? — a string reaching Prisma throws a
 * PrismaClientValidationError (a raw 500). Returns the normalized value, or
 * an error message naming the field and accepted forms.
 */
export function normalizePr(
  value: unknown,
):
  | { ok: true; value: number | null | undefined }
  | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true, value };
  let n: number | undefined;
  if (typeof value === "number") {
    n = value;
  } else if (typeof value === "string") {
    const s = value.trim();
    const m = PR_URL_RE.exec(s);
    if (m) n = Number(m[1]);
    else if (/^\d+$/.test(s)) n = Number(s);
  }
  if (n === undefined || !Number.isSafeInteger(n) || n <= 0 || n > PR_MAX) {
    return {
      ok: false,
      error: `pr must be ${PR_ACCEPTED_FORMS}`,
    };
  }
  return { ok: true, value: n };
}

const CAUSED_BY_PR_RE = /^[^/\s#]+\/[^/\s#]+#[1-9]\d*$/;

/**
 * Task.causedByPr is `org/repo#number` — the PR a defect came from (not `pr`,
 * the PR the task itself produces). Returns an error message naming the
 * field and the expected form, or null when valid.
 */
export function causedByPrError(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    !CAUSED_BY_PR_RE.test(value) ||
    Number(value.slice(value.indexOf("#") + 1)) > PR_MAX
  ) {
    return `causedByPr must be in org/repo#number format (e.g. org/repo#12), got ${JSON.stringify(value)}`;
  }
  return null;
}

export const SPEC_COMPLIANCE_RESULTS = ["met", "partial", "not_met"] as const;

/**
 * Task.specComplianceResult is a JSON array of `{ criterion, result }` where
 * result is met | partial | not_met. Returns an error message or null.
 */
export function specComplianceResultError(value: unknown): string | null {
  const shape =
    "specComplianceResult must be an array of { criterion: string, result: 'met' | 'partial' | 'not_met' }";
  if (!Array.isArray(value)) return shape;
  for (const e of value) {
    if (
      typeof e !== "object" ||
      e === null ||
      typeof (e as { criterion?: unknown }).criterion !== "string" ||
      !(SPEC_COMPLIANCE_RESULTS as readonly unknown[]).includes(
        (e as { result?: unknown }).result,
      )
    ) {
      return shape;
    }
  }
  return null;
}
