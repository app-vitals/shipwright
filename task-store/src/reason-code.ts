/**
 * Block reason codes and expected resolvers (pipeline-friction Feature 1).
 *
 * Pure module, no database access. `SEEDED_REASON_CODES` is the source of truth for the
 * pattern table; `plugins/shipwright/skills/unblock/SKILL.md` stays hand-edited and a content
 * test fails when it stops listing a pattern marked `inUnblock`.
 */

export type Resolver = "human" | "automation" | "either";
export type ResolverOrUnknown = Resolver | "unknown";

export const UNCLASSIFIED = "unclassified";
export const NONE = "none";

export interface SeededReasonCode {
  code: string;
  resolver: Resolver;
  /** Text must start with this (case-sensitive). */
  prefix?: string;
  /** Text must contain this (case-sensitive). When `prefix` is also set, both must hold. */
  substring?: string;
  /** Sample raw text that the row matches; used by tests. */
  sample: string;
  /** True when the unblock command's pattern table lists this row. */
  inUnblock: boolean;
}

/** Pattern rows, in match order: the first row that matches wins. */
export const SEEDED_REASON_CODES: readonly SeededReasonCode[] = [
  {
    code: "main_red",
    resolver: "either",
    prefix: "main_red:",
    sample: "main_red: main @ abc1234 is failing build, test",
    inUnblock: true,
  },
  {
    code: "external_ci",
    resolver: "human",
    prefix: "external_ci:",
    sample: "external_ci: deploy-preview — registry outage",
    inUnblock: true,
  },
  {
    code: "ci_flaky",
    resolver: "automation",
    prefix: "ci_flaky:",
    sample: "ci_flaky: e2e failed again after one rerun",
    inUnblock: true,
  },
  {
    code: "ci_needs_human",
    resolver: "human",
    prefix: "ci_needs_human:",
    sample: "ci_needs_human: needs a credential rotation",
    inUnblock: true,
  },
  {
    code: "post_merge_ci_failed",
    resolver: "human",
    substring: "Post-merge CI failed",
    sample: "Post-merge CI failed — run 123",
    inUnblock: true,
  },
  {
    code: "squash_merge_failed",
    resolver: "either",
    substring: "Squash merge failed",
    sample: "Squash merge failed — conflict",
    inUnblock: true,
  },
  {
    code: "branch_protection",
    resolver: "human",
    substring: "Merge blocked by branch protection",
    sample: "Merge blocked by branch protection — needs approval",
    inUnblock: true,
  },
  {
    code: "gate",
    resolver: "human",
    prefix: "gate:",
    sample:
      "gate: review missing shipwright:code-reviewer (2 consecutive misses; no further automatic attempt)",
    inUnblock: true,
  },
  {
    code: "skip_spin",
    resolver: "either",
    prefix: "Auto-blocked after",
    substring: "consecutive skips",
    sample:
      "Auto-blocked after 5 consecutive skips (dispatched but found nothing to do)",
    inUnblock: true,
  },
  {
    code: "ci_streak",
    resolver: "human",
    prefix: "Auto-blocked after",
    substring: "consecutive patch cycles hitting the same CI failure",
    sample:
      "Auto-blocked after 3 consecutive patch cycles hitting the same CI failure (build)",
    inUnblock: true,
  },
  {
    code: "needs_review",
    resolver: "human",
    prefix: "needs-review:",
    sample: "needs-review: choose one of a, b",
    inUnblock: false,
  },
  {
    code: "implementation_blocked",
    resolver: "human",
    substring: "implementation_blocked_after_model_escalation",
    sample: "implementation_blocked_after_model_escalation",
    inUnblock: true,
  },
  {
    code: "requirements_not_met",
    resolver: "human",
    substring: "requirements_not_met",
    sample: "requirements_not_met",
    inUnblock: true,
  },
  {
    code: "pr_creation_failed",
    resolver: "either",
    substring: "pr_creation_failed",
    sample: "pr_creation_failed",
    inUnblock: true,
  },
  {
    code: "ci_max_retries_exhausted",
    resolver: "human",
    substring: "ci_max_retries_exhausted",
    sample: "ci_max_retries_exhausted",
    inUnblock: true,
  },
  {
    code: "pattern_violations",
    resolver: "either",
    substring: "pattern_violations",
    sample: "pattern_violations",
    inUnblock: true,
  },
  {
    code: "merge_conflict",
    resolver: "either",
    substring: "merge-conflict",
    sample: "merge-conflict resolution blocked",
    inUnblock: true,
  },
  {
    code: "review_disagreement",
    resolver: "human",
    substring: "second-round disagreement",
    sample: "second-round disagreement with reviewer",
    inUnblock: true,
  },
  {
    code: "structurally_unfixable",
    resolver: "human",
    substring: "structurally unfixable",
    sample: "structurally unfixable: write under .claude/**",
    inUnblock: true,
  },
  {
    code: "withheld_for_privacy",
    resolver: "human",
    substring: "withheld for privacy",
    sample: "finding withheld for privacy — a person needs to look — blocked",
    inUnblock: true,
  },
  {
    code: "review_finding_fix_blocked",
    resolver: "either",
    substring: "review-finding fix blocked",
    sample: "review-finding fix blocked",
    inUnblock: true,
  },
  {
    code: "ci_fix_blocked",
    resolver: "either",
    substring: "CI-fix blocked",
    sample: "CI-fix blocked after 3 attempts",
    inUnblock: true,
  },
];

/** Generic codes with no pattern; written only through an explicit `reasonCode`. */
export const GENERIC_REASON_CODES: Readonly<Record<string, Resolver>> = {
  superseded: "automation",
  contract_change_gate: "human",
  patch_no_progress: "either",
  needs_decision: "human",
  precondition_missing: "either",
  access_required: "human",
  invalid_task: "either",
  quality_gate_failed: "human",
  policy_guard: "human",
  waiting_on_dependency: "either",
  human_in_progress: "human",
  orphaned: "automation",
};

const RESOLVER_BY_CODE: ReadonlyMap<string, Resolver> = new Map<
  string,
  Resolver
>([
  ...SEEDED_REASON_CODES.map((r) => [r.code, r.resolver] as const),
  ...Object.entries(GENERIC_REASON_CODES),
]);

function matches(row: SeededReasonCode, text: string): boolean {
  if (row.prefix !== undefined && !text.startsWith(row.prefix)) return false;
  if (row.substring !== undefined && !text.includes(row.substring))
    return false;
  return true;
}

/**
 * Derive a reason code. An explicit non-blank code wins; otherwise the first matching
 * seeded row; otherwise `unclassified`. Blank text (and no explicit code) is `none`.
 */
export function deriveReasonCode(
  text: string | null | undefined,
  explicit?: string | null,
): string {
  if (explicit !== undefined && explicit !== null && explicit.trim() !== "")
    return explicit;
  if (text === undefined || text === null || text.trim() === "") return NONE;
  for (const row of SEEDED_REASON_CODES) {
    if (matches(row, text)) return row.code;
  }
  return UNCLASSIFIED;
}

/** Expected resolver for a code; `unknown` for an unseeded code and for `unclassified`. */
export function resolverFor(code: string): ResolverOrUnknown {
  return RESOLVER_BY_CODE.get(code) ?? "unknown";
}

export interface MainRedGroupKey {
  /** Base-branch commit named in the reason (`{main-sha}`). */
  baseCommit: string;
  /** Failing check signature (`{signature}`). */
  check: string;
}

const MAIN_RED_RE = /^main_red:\s+\S+\s+@\s+(\S+)\s+is failing\s+(\S.*)$/s;

/**
 * Parse `main_red: {base} @ {main-sha} is failing {signature}`. Returns null for text
 * that is not a `main_red:` reason or does not carry both parts.
 */
export function parseMainRedGroupKey(
  text: string | null | undefined,
): MainRedGroupKey | null {
  if (!text) return null;
  const m = MAIN_RED_RE.exec(text.trim());
  if (!m) return null;
  return { baseCommit: m[1] as string, check: (m[2] as string).trim() };
}
