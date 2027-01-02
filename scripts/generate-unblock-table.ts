/**
 * Writes the reason-code tables of the unblock skill from the code table in
 * `task-store/src/reason-code.ts`, which stays the only home of the codes and
 * their patterns. This script adds what a person triaging needs for each row.
 *
 * Usage: bun run generate:unblock-table && bun run generate:plugin
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  GENERIC_REASON_CODES,
  SEEDED_REASON_CODES,
} from "../task-store/src/reason-code.ts";

export const UNBLOCK_SKILL = "skills/unblock/SKILL.md";

export interface Guidance {
  /** The phase that writes the reason. */
  phase: string;
  /** Text after the pattern; may be empty. */
  note: string;
  /** Where the reason is read. */
  fields: string;
}

/** One entry for each row marked `inUnblock`, in the order the table lists them. */
export const GUIDANCE: Readonly<Record<string, Guidance>> = {
  implementation_blocked: {
    phase: "dev-task",
    note: ``,
    fields: "task: `blockedReason`",
  },
  requirements_not_met: {
    phase: "dev-task",
    note: ``,
    fields: "task: `blockedReason`",
  },
  pr_creation_failed: {
    phase: "dev-task",
    note: ``,
    fields: "task: `blockedReason`",
  },
  ci_max_retries_exhausted: {
    phase: "dev-task",
    note: ``,
    fields: "task: `blockedReason`",
  },
  pattern_violations: {
    phase: "dev-task",
    note: `(historic; dev-task no longer writes it)`,
    fields: "task: `blockedReason`",
  },
  merge_conflict: {
    phase: "patch",
    note: `(resolution blocked)`,
    fields: "task: `blockedReason`",
  },
  review_disagreement: {
    phase: "patch",
    note: `(reviewer vs. automated fix, blocked)`,
    fields: "task: `blockedReason`",
  },
  structurally_unfixable: {
    phase: "patch",
    note: `(finding requires a write under \`{% include config-root %}/**\`, which {% include config-root-blocker-cli %} — blocked on the first round)`,
    fields: "task: `blockedReason`",
  },
  withheld_for_privacy: {
    phase: "patch",
    note: `(a review finding was rewritten for privacy; patch never sees the original — see "Withheld-finding blocks" below)`,
    fields: "task: `blockedReason`; PR: `blockedReason`",
  },
  review_finding_fix_blocked: {
    phase: "patch",
    note: ``,
    fields: "task: `blockedReason`",
  },
  main_red: {
    phase: "patch",
    note: `(the PR's CI failure is inherited from a red base branch — nothing for patch to fix on the PR; \`blockedReason\` is \`main_red: {base} @ {main-sha} is failing {signature}\`)`,
    fields: "task: `blockedReason`; PR: `blockedReason`",
  },
  external_ci: {
    phase: "patch",
    note: `(the PR's CI failure has a cause outside the repo; \`blockedReason\` is \`external_ci: {check} — {cause}\`)`,
    fields: "task: `blockedReason`; PR: `blockedReason`",
  },
  ci_flaky: {
    phase: "patch",
    note: `(a possibly intermittent failure was rerun once at this head commit and failed again; \`blockedReason\` says it was retried)`,
    fields: "task: `blockedReason`; PR: `blockedReason`",
  },
  ci_fix_blocked: {
    phase: "patch",
    note: ``,
    fields: "task: `blockedReason`",
  },
  ci_needs_human: {
    phase: "patch",
    note: `(repo-declared CI escalation from the base branch's \`.shipwright/ci-escalations.json\`; the text after the prefix is the repo's remedy — see "\`ci_needs_human:\` blocks (patch)" in Step 6b)`,
    fields: "task: `blockedReason`; PR: `blockedReason`",
  },
  post_merge_ci_failed: {
    phase: "merge",
    note: ``,
    fields: "task: `blockedReason`; PR: `blockedReason`",
  },
  squash_merge_failed: {
    phase: "merge",
    note: ``,
    fields: "task: `blockedReason`; PR: `blockedReason`",
  },
  branch_protection: {
    phase: "merge",
    note: `(a self-review APPROVE does not satisfy the required-review rule — a human adds a real approval or configures a ruleset bypass actor before retry)`,
    fields: "task: `blockedReason`; PR: `blockedReason`",
  },
  gate: {
    phase: "dispatch gate",
    note: `exact format is \`\` gate: \${phase} missing \${types} (\${n} consecutive misses; no further automatic attempt) \`\` — written by the required-dispatch gate in \`enforce\` mode on the second consecutive miss; \`\${phase}\` is \`review\` or \`dev-task\`, \`\${types}\` the comma-separated required dispatch types the run never made`,
    fields: "task: `blockedReason`; PR: `blockedReason`",
  },
  skip_spin: {
    phase: "spin-detection — skip-count (`recordSkip`)",
    note: `exact format is \`\` Auto-blocked after \${N} consecutive skips (dispatched but found nothing to do) \`\` — tracked via \`skipCount\`; **not task-only** — \`Task\` and \`PullRequest\` each carry their own \`skipCount\`/\`lastSkippedAt\` (\`task-store/prisma/schema.prisma\`) and \`PullRequestService.recordSkip()\` produces this identical blockedReason string on a PR-only record (no linked task), just like \`TaskService.recordSkip()\` does on a task — distinct from (though similarly named to) the PR CI-failure-streak variant below`,
    fields: "task: `blockedReason`; PR: `blockedReason`",
  },
  ci_streak: {
    phase:
      "spin-detection — PR CI-failure streak (`patch()`/`ciFailureSignature`)",
    note: `exact format is \`\` Auto-blocked after \${N} consecutive patch cycles hitting the same CI failure (\${signature}) \`\` — PR-only, tracked via \`consecutiveCiFailureCount\` on the PR record (a distinct counter from task-side \`skipCount\`); \`POST /prs/:id/unblock\` (Step 6b) resets the streak counter and signature along with the block, so the next patch cycle starts a fresh streak`,
    fields: "PR: `blockedReason` only",
  },
};

const BLOCK =
  /<!-- reason-codes:start[^>]*-->[\s\S]*?<!-- reason-codes:end -->/;

/** The generated block, markers included. */
export function renderBlock(
  guidance: Readonly<Record<string, Guidance>> = GUIDANCE,
): string {
  const listed = SEEDED_REASON_CODES.filter((r) => r.inUnblock);
  const missing = listed.filter((r) => !guidance[r.code]).map((r) => r.code);
  const unused = Object.keys(guidance).filter(
    (code) => !listed.some((r) => r.code === code),
  );
  if (missing.length > 0 || unused.length > 0)
    throw new Error(
      `unblock guidance is out of step with the code table: missing [${missing.join(", ")}], unused [${unused.join(", ")}]`,
    );

  const rows = Object.entries(guidance).flatMap(([code, g]) =>
    listed
      .filter((r) => r.code === code)
      .map((r) => {
        const pattern =
          r.prefix !== undefined && r.substring !== undefined
            ? `starts with \`${r.prefix}\` and contains \`${r.substring}\``
            : r.prefix !== undefined
              ? `starts with \`${r.prefix}\``
              : `\`${r.substring}\``;
        const note =
          g.note === ""
            ? ""
            : g.note.startsWith("(")
              ? ` ${g.note}`
              : ` — ${g.note}`;
        return `| **${g.phase}** | ${pattern}${note} | \`${code}\` | ${g.fields} |`;
      }),
  );
  const rest = [
    ...new Set([
      ...SEEDED_REASON_CODES.map((r) => r.code),
      ...Object.keys(GENERIC_REASON_CODES),
    ]),
  ].filter((code) => !(code in guidance));

  return [
    "<!-- reason-codes:start (generated: bun run generate:unblock-table) -->",
    "| Origin phase | pattern (substring match) | code | field(s) to check |",
    "|---|---|---|---|",
    ...rows,
    "",
    `Codes with no row above: ${rest.map((c) => `\`${c}\``).join(", ")}. \`other\` is for a reason no code covers.`,
    "<!-- reason-codes:end -->",
  ].join("\n");
}

/** `source` with its generated block replaced; throws when the markers are gone. */
export function applyBlock(source: string): string {
  if (!BLOCK.test(source)) throw new Error("reason-codes markers not found");
  return source.replace(BLOCK, () => renderBlock());
}

if (import.meta.main) {
  const file = join(import.meta.dir, "../plugin-src/shipwright", UNBLOCK_SKILL);
  writeFileSync(file, applyBlock(readFileSync(file, "utf8")));
}
