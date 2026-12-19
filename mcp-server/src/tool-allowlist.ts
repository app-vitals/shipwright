/**
 * tool-allowlist.ts
 * Curates the full generated MCP tool set down to the agreed public surface:
 * reads plus ordinary field edits (create/update task, update PR fields).
 *
 * Pipeline-internal lifecycle ops (claim/heartbeat/complete/fail/release) and
 * all token-management routes are excluded. The filter lives here — outside the
 * generated file — so that regenerating generated-tools.ts never inadvertently
 * re-exposes excluded ops.
 */

import type { GeneratedTool } from "./generated-tools.ts";

/**
 * Tools excluded from the public MCP surface.
 *
 * Excluded categories:
 * - Pipeline-internal lifecycle ops: tasks_claim, tasks_heartbeat, tasks_complete,
 *   tasks_fail, tasks_release, tasks_skip, tasks_reset, tasks_unblock
 * - Destructive ops: tasks_delete
 * - Token-management routes: tokens_list, tokens_create, tokens_update, tokens_delete
 * - PR lifecycle ops: prs_claim, prs_claim_next, prs_heartbeat, prs_complete,
 *   prs_patch, prs_release, prs_skip, prs_reset
 * - Audit-trail / finding routes: tasks_events, prs_events, prs_findings
 *
 * Note this is a deny-list: a newly generated tool is exposed unless it is
 * named here. `tasks_events`, `prs_events` and `prs_findings` were surfaced
 * when PTL-3.1 regenerated generated-tools.ts (the committed file had drifted
 * behind openapi.json), and are excluded to keep the public surface at the
 * agreed 9 tools — `prs_findings` is a write op in the same
 * pipeline-internal category as the lifecycle routes above, and the two
 * `*_events` routes are audit-trail internals. Widening the public MCP
 * surface is a deliberate decision, not a side effect of regeneration.
 *
 * SESH-2.2 decision (regeneration that added GET /sessions and
 * GET /sessions/{slug} to task-store/openapi.json): `sessions_list` and
 * `sessions_get` are deliberately NOT added here — they stay on the public
 * surface, bringing it to 11 tools. Reasoning: both are read-only GETs, and
 * task-store/src/routes/sessions.ts always builds an `agentScope` for any
 * token with a non-null `agentId` (an empty `repos` list degrades to
 * assignee-only visibility inside SessionService's `hasQualifyingTask()`
 * rather than to unrestricted access — fail-safe-restrictive, not
 * fail-open). That's the same shape as the already-public `tasks_list` /
 * `tasks_get` / `prs_list` / `prs_get` (agent-token-scoped reads), not the
 * shape of what's excluded above: `prs_findings` is a write op, and
 * `tasks_events` / `prs_events` are audit-trail internals unrelated to
 * per-agent scoping. This is a considered inclusion, not an omission.
 *
 * `sessions_update` (PATCH /sessions/{slug}, added to task-store/openapi.json
 * for SESH-3.1) is excluded here, not added to the public surface. Since
 * PWE-1.1 the route follows task-store scope (agent tokens may write when
 * every repo in the session is in their scope; otherwise 404/403) rather than
 * being admin-only, but it stays a write op outside the agreed edit surface —
 * the same "write op" category as `prs_findings`, not the "agent-token-scoped
 * read" category — so exposing it is a separate decision.
 *
 * POM-1.1 (PR origin metrics) added two routes: `POST /prs/census` (batch
 * upsert of authorLogin/headRef/title/state/mergedAt/prCreatedAt/origin,
 * keyed by (repo, prNumber)) and `GET /prs/census/cursor` (the incremental-
 * search-window cursor POM-4.1's census sweep reads). `prs_census` is
 * excluded here — deliberately, per POM-1.1's brief — as a write op in the
 * same category as `prs_findings`/`sessions_update`. `prs_cursor` (the
 * cursor GET) stays public: it's a read, scoped by `?repo=` the same way
 * `prs_list`/`prs_get` already are.
 *
 * UNB-1.1 added `POST /tasks/{id}/unblock` (an atomic
 * status='blocked'->'pending' transition, mirroring `/claim`'s conditional-
 * UPDATE pattern). `tasks_unblock` is excluded here, in the same
 * pipeline-internal lifecycle category as `tasks_fail`/`tasks_release`/
 * `tasks_skip`/`tasks_reset` above — it's a claim/skip-state mutation via a
 * dedicated atomic route, not the "ordinary field edit" shape the public
 * surface is scoped to.
 *
 * PLU-2.2 added `/documents` (planning documents). `documents_list` (a
 * read-only GET, scoped to the caller's account and repos) stays public.
 * `documents_create` (register) and `documents_update` (PATCH) are excluded:
 * they are write ops in the same "outside the agreed edit surface" category
 * as `sessions_update` / `prs_census` — document registration is driven by
 * the planning skills over HTTP, not by ad hoc MCP callers.
 *
 * pipeline-friction-3.1 added `GET /block-episodes` and
 * `GET /block-episodes/summary` (block-episode list and summary reads); both
 * are excluded, so regenerating the tool set never exposes them.
 *
 * quality-recording-2.1 added `POST /prs/{id}/review-passes` (record one
 * review pass: per-reviewer outcomes and per-finding rows) and its read,
 * `GET /prs/{id}/review-passes`. Both derive the same tool name,
 * `prs_review_passes`, which is excluded: the write is recorded by the
 * review command, not by ad hoc MCP callers, and the read is a quality
 * record kept off the public surface with it.
 *
 * quality-recording-6.1 added `PUT /prs/{id}/review-passes/{passKey}/github-review-id`
 * (set the posted review id on a pass). Its derived tool name,
 * `prs_github_review_id`, is excluded: the review command writes it after
 * posting, not ad hoc MCP callers.
 *
 * pipeline-friction-2.2 added `GET /prs/{id}/ci-results` (the CI workflow
 * results recorded for a PR; they are written through `PATCH /prs/{id}`,
 * which already has a tool). Its derived tool name, `prs_ci_results`, is
 * excluded: the agent's PR-state pass writes them and the read is a quality
 * record kept off the public surface.
 *
 * pipeline-friction-3.2 added `GET /ci-results` and `GET /ci-results/summary`
 * (the CI result list and the flake summary by workflow and phase). Their
 * derived tool names, `ci-results_list` and `ci-results_summary`, are
 * excluded: they are quality records kept off the public surface.
 *
 * metrics-quality-tab-6.3 added `GET /review-findings` (a paged, account-scoped
 * list of review findings for an export). Its derived tool name,
 * `review-findings_list`, is excluded: it is a quality record kept off the
 * public surface.
 *
 * readonly-mcp-server-7.1 added `GET /review-findings/summary` (grouped
 * counts of review findings). Its derived tool name,
 * `review-findings_summary`, is excluded: it is a quality record kept off the
 * public surface.
 *
 * adherence-reasons-3.5 added `GET /gate-events` (a paged, account-scoped
 * list of PR gate events for the adherence summary). Its derived tool name,
 * `gate-events_list`, is excluded: it is a quality record kept off the public
 * surface.
 *
 * metrics-quality-tab 4.2 added `GET /verification-checks/summary` (check
 * counts by name and status). Its derived tool name,
 * `verification-checks_summary`, is excluded.
 * metrics-quality-tab-4.1 added `GET /task-summaries/edited-after-planning`
 * (count of tasks whose description or model changed after creation). Its
 * derived tool name, `task-summaries_edited_after_planning`, is excluded: it
 * is a quality record for the metrics dashboard, kept off the public surface.
 *
 * metrics-quality-tab-4.3 added `GET /review-passes/summary` (the review-pass
 * summary by reviewer type). Its derived tool name, `review-passes_summary`,
 * is excluded: it is a quality record kept off the public surface.
 */
export const EXCLUDED_TOOLS: readonly string[] = [
  // tasks: pipeline-internal lifecycle
  "tasks_claim",
  "tasks_heartbeat",
  "tasks_complete",
  "tasks_fail",
  "tasks_release",
  "tasks_skip",
  "tasks_reset",
  "tasks_unblock",
  // tasks: destructive
  "tasks_delete",
  // tokens: all token-management
  "tokens_list",
  "tokens_create",
  "tokens_update",
  "tokens_delete",
  // prs: pipeline-internal lifecycle
  "prs_claim",
  "prs_claim_next",
  "prs_heartbeat",
  "prs_complete",
  "prs_patch",
  "prs_release",
  "prs_skip",
  "prs_reset",
  // audit-trail reads + the findings write op
  "tasks_events",
  "prs_events",
  "prs_findings",
  // sessions: write op outside the agreed edit surface
  "sessions_update",
  // prs: census batch-upsert write op (POM-1.1) — prs_cursor (the read-only
  // cursor GET) stays public, see the doc comment above.
  "prs_census",
  // documents: planning-document write ops (PLU-2.2) — documents_list stays public.
  "documents_create",
  "documents_update",
  // sessions: the plan write op (PWE-3.1, POST /sessions/{slug}/plan) — a
  // planning-pipeline write in the same category as documents_create.
  "sessions_plan",
  // tasks/prs: required-dispatch gate outcome writes (review-dispatch-gate-3.3,
  // POST /tasks/{id}/gate and /prs/{id}/gate) — recorded by the loop, not by
  // ad hoc MCP callers.
  "tasks_gate",
  "prs_gate",
  // prs: review-pass records (quality-recording-2.1, POST and GET
  // /prs/{id}/review-passes — one tool name for both).
  "prs_review_passes",
  // prs: CI workflow results (pipeline-friction-2.2, GET /prs/{id}/ci-results).
  "prs_ci_results",
  // prs: posted GitHub review id on a review pass (quality-recording-6.1,
  // PUT /prs/{id}/review-passes/{passKey}/github-review-id).
  "prs_github_review_id",
  // block-episodes: read-only list and summary (pipeline-friction-3.1) —
  // pipeline-friction analytics, not part of the agreed public surface. The
  // generator names tools from the path, hyphen included.
  "block-episodes_list",
  "block-episodes_summary",
  // ci-results: CI result list and summary reads (pipeline-friction-3.2).
  "ci-results_list",
  "ci-results_summary",
  // review-findings: paged review-finding export list (metrics-quality-tab-6.3).
  "review-findings_list",
  "review-findings_summary",
  // review-findings/advisory-siblings: paged advisory sibling finding list.
  "review-findings_advisory_siblings",
  // review-passes/sibling-usage: paged per-reviewer sibling usage list.
  "review-passes_sibling_usage",
  // gate-events: paged PR gate-event list (adherence-reasons-3.5).
  "gate-events_list",
  // verification-checks: summary by check name and status (metrics-quality-tab
  // 4.2) — an aggregate read kept off the public surface.
  "verification-checks_summary",
  // task-summaries: edited-after-planning count (metrics-quality-tab-4.1).
  "task-summaries_edited_after_planning",
  // review-passes: summary by reviewer type (metrics-quality-tab-4.3).
  "review-passes_summary",
] as const;

/**
 * Filter a generated tool list down to the agreed public surface.
 * Allowed tools: tasks_list, tasks_create, tasks_bulk, tasks_distinct,
 * tasks_get, tasks_update, prs_list, prs_get, prs_update, prs_cursor,
 * sessions_list, sessions_get (12 total).
 */
export function allowedTools(tools: GeneratedTool[]): GeneratedTool[] {
  const excluded = new Set<string>(EXCLUDED_TOOLS);
  return tools.filter((tool) => !excluded.has(tool.name));
}
