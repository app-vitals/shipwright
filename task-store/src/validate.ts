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

/**
 * Task.prUrl is rendered as a link, so a write may only set an http(s) URL.
 * null and "" clear it. Returns an error message or null.
 */
export function prUrlError(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (
    typeof value === "string" &&
    /^https?:\/\//i.test(value) &&
    URL.canParse(value)
  ) {
    return null;
  }
  return "prUrl must be an http or https URL, or null";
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

export interface IgnoredHandoffField {
  field: string;
  reason: string;
}

const RESULT_SPELLINGS: Record<
  string,
  (typeof SPEC_COMPLIANCE_RESULTS)[number]
> = { met: "met", partial: "partial", not_met: "not_met" };

/** Maps `MET`, `Partial`, `NOT MET`, `not-met` ... to met | partial | not_met, or null. */
function canonicalSpecResult(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return (
    RESULT_SPELLINGS[
      value
        .trim()
        .toLowerCase()
        .replace(/[\s-]+/g, "_")
    ] ?? null
  );
}

/**
 * PATCH-only leniency for the three dev-task reporting fields
 * (`specComplianceResult`, `ciGateResult`, `docsSkipReason`). A malformed value
 * is removed from `body` (so the stored value is kept) and returned as
 * `{ field, reason }`; the rest of the PATCH is applied. Inside a valid array
 * the reviewer's own spellings of `result` are rewritten to the canonical form.
 * An unusable value is never turned into a made-up result. `null` (clear) and
 * absent fields are left alone.
 */
export function normalizeHandoffFields(
  body: Record<string, unknown>,
): IgnoredHandoffField[] {
  const ignored: IgnoredHandoffField[] = [];
  for (const f of [
    "ciGateResult",
    "docsSkipReason",
    "pluginVersion",
    "stampModel",
  ] as const) {
    const v = body[f];
    if (v != null && typeof v !== "string") {
      delete body[f];
      ignored.push({ field: f, reason: `${f} must be a string or null` });
    }
  }
  const spec = body.specComplianceResult;
  if (spec != null) {
    const shape =
      "specComplianceResult must be an array of { criterion: string, result: 'met' | 'partial' | 'not_met' }";
    let next: { criterion: string; result: string }[] | null = null;
    if (Array.isArray(spec)) {
      next = [];
      for (const e of spec) {
        const result =
          typeof e === "object" && e !== null
            ? canonicalSpecResult((e as { result?: unknown }).result)
            : null;
        if (
          result === null ||
          typeof (e as { criterion?: unknown }).criterion !== "string"
        ) {
          next = null;
          break;
        }
        next.push({ ...(e as object), result } as {
          criterion: string;
          result: string;
        });
      }
    }
    if (next === null) {
      delete body.specComplianceResult;
      ignored.push({ field: "specComplianceResult", reason: shape });
    } else {
      body.specComplianceResult = next;
    }
  }
  return ignored;
}
