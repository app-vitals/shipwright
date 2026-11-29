# Plan: prompt-audit-removal

Session: `prompt-audit-removal` · Home repo: `app-vitals/shipwright` · Targets: `app-vitals/shipwright`, `app-vitals/agent`
Initiative: SWI-4 (requested by Dave; scope agreed with Dan 2026-11-28). No product spec; scope came from the Slack discussion.

## Goal

Remove everything we will not use soon, and keep the production A/B adherence flow. Adherence stays the explicit, concrete measure: a required-steps table per command, scored from run data, with no LLM-as-judge. Things come back as the A/B adherence work shows they are needed. Replay evals, prd/plan-session measurement and automation are a separate later initiative.

## Technical Design

**Remove prompt audit (shipwright).** Nothing kept imports `plugins/shipwright/scripts/prompt-audit/` (checked by grep; only `check-prompt-audit.ts` and the three skills' content tests reference it). Order matters for agents that opted in to the disabled-by-default `prompt-audit-maintenance` cron: remove the cron default and delete the persisted `prompt-audit-maintenance` rows first (1.2), then the skills and scripts it invokes (1.3). Defaults are seeded per agent, so removing the default in `admin/src/coding/coding-specialty-defaults.ts` alone leaves existing rows running `/shipwright:prompt-scan` and `check-prompt-audit.ts`. 1.2 follows the patrol-crons precedent in `docs/migration.md` (the retired seeded rows are deleted from existing coding agents on the next reconcile); the executor confirms where that retired-name mechanism lives and, if it cannot cover this name, deletes the rows by migration or the admin cron API. 1.2 also updates the default's consumers: `admin/src/coding/coding-specialty-defaults.unit.test.ts` and `admin/src/agent-cron-jobs.coding.integration.test.ts` (the `toContain("prompt-audit-maintenance")` assertion), and notes the removal in `docs/migration.md`.

**1.3 edit list** (the doc and test guards that reference the removed surface): `CLAUDE.md` (the `docs/prompt-audit.md` and `docs/prompt-audit-calibration.md` entries); `plugins/shipwright/README.md` (`/prompt-scan`, `/prompt-fix`, `/prompt-eval` rows); `plugins/shipwright/TESTING.md` (rows 47, 48, 49, 56); `plugins/shipwright/references/user-guide.md` (cron table row); `plugins/shipwright/references/coding-cron-guidance.md` (`check-prompt-audit.ts` line) and its `coding-cron-guidance.content.test.ts`; `plugins/shipwright/references/decisions-registry.md` and `decisions-registry.content.test.ts` (the "third instance: prompt-audit" describe block asserts `.claude/shipwright/prompt-audit-decisions.md`, which 1.4 deletes, so drop that block and the registry's third-instance text here); `site/src/content/docs/cron-jobs.mdx` (cron row); `docs/agent-ops.md`, `docs/suppressions.md`, `docs/architecture.md`, `docs/agent-key-files.md`, `docs/platform/agent-api-ops.md` and `docs/consolidation.md` (prompt-audit mentions); and the deletions of `docs/prompt-audit.md`, `docs/prompt-audit-calibration.md`, `plugins/shipwright/scripts/prompt-audit/`, `check-prompt-audit.ts` (+ unit test) and the three skills and commands (`prompt-scan`, `prompt-fix`, `prompt-eval`). The executor re-greps `prompt-audit|prompt-scan|prompt-fix|prompt-eval` outside `planning/` and `docs/superpowers/` before finishing. The 2026-10-24 Sonnet 5.5 decision (PAU-2.4) moves to `docs/decisions/` first (1.1) so deleting `docs/prompt-audit.md` loses nothing. `.claude/shipwright/prompt-audit-decisions.md` is under `.claude/**`, which the CLI blocks for agents, so its deletion is a HITL task (1.4). DTA-4.1 (adherence metric in prompt-audit) is already deployed; its code (`prompt-audit/adherence.ts`) goes with the rest. The run telemetry (`skillUsage`, `baseline*`, `turns`, `contextFingerprint`) stays: the adherence report reads it.

**Remove transcript uploads (cross-repo).** The loop upload (#5072) is consumer code in `agent/src/coding/` plus chart values here. The runtime uploader, `AgentExtensionContext.transcriptUploader`, the `features.transcriptUpload`/`loopTranscriptUpload` flags, the admin `PUT/GET .../transcript` routes and the `AgentCronRunTranscript` table live in `app-vitals/agent`. Expand/migrate/contract order: 2.1 (shipwright stops using the capability) then 2.2 (runtime and extension contract) then 2.3 (admin routes, table, flags, chart env) then 2.4 (shipwright chart values no longer rendered, plus the admin `transcript-config` consumers: the `platform-flags.unit.test.ts` transcript entry, regenerated `admin/openapi.json` and `admin/src/coding/admin-types.ts`, and `charts/shipwright/tests/admin_platform_flags_off_test.yaml`). Local transcripts on the agent stay; `investigate-stuck` and `investigate-cron` read those.

**A/B adherence (keep, extend).** The variant switch (`resolvePhaseCommand`, `SHIPWRIGHT_LOOP_<PHASE>_ALT_*`) already covers every `LoopPhase`, and the report already scores dev-task, patch and review from tables in `plugins/shipwright/references/required-steps/`. Add per-arm mean turns, duration and first-turn context tokens (3.1), and a pure verdict helper (3.2) with a minimum of 20 runs per arm and a stated minimum detectable effect, so an underpowered trial cannot read as "no difference".

## Tasks

| Task | Title | Repo | Layer | Depends on | h | Cx/Model | HITL |
|---|---|---|---|---|---|---|---|
| prompt-audit-removal-1.1 | docs: move Sonnet 5.5 cutover decision to docs/decisions | shipwright | Shared | none | 1 | 1/haiku | |
| prompt-audit-removal-1.2 | chore: remove the prompt-audit-maintenance cron default and persisted rows | shipwright | Background | none | 3 | 2/sonnet | |
| prompt-audit-removal-1.3 | chore: remove prompt-audit scripts, skills, commands and docs | shipwright | Shared | 1.1, 1.2 | 5 | 3/sonnet | |
| prompt-audit-removal-1.4 | chore: delete .claude prompt-audit decisions registry | shipwright | Shared | 1.3 | 1 | 1/haiku | ⚠ HITL |
| prompt-audit-removal-2.1 | chore: remove loop transcript upload from the shipwright agent | shipwright | Background | none | 3 | 3/sonnet | |
| prompt-audit-removal-2.2 | refactor: remove the runtime transcript uploader and extension capability | agent | Background | 2.1 | 4 | 4/sonnet | |
| prompt-audit-removal-2.3 | chore: remove the cron-run transcript API, table and flags | agent | Database | 2.2 | 6 | 5/opus | |
| prompt-audit-removal-2.4 | chore: remove admin.transcriptApi chart values, docs and transcript-config consumers | shipwright | Shared | 2.3 | 3 | 2/sonnet | |
| prompt-audit-removal-3.1 | feat: add per-arm turns, duration and context to the adherence report | shipwright | API | none | 4 | 3/sonnet | |
| prompt-audit-removal-3.2 | feat: add minimum-sample and MDE verdict for A/B arms | shipwright | API | 3.1 | 5 | 4/sonnet | |

## Dependency Map

```
[START]
  ├─ 1.1 (no deps) ─┐
  ├─ 1.2 (no deps) ─┴─> 1.3 ─> 1.4 ⚠ HITL
  ├─ 2.1 (no deps) ─> 2.2 [agent] ─> 2.3 [agent] ─> 2.4
  └─ 3.1 (no deps) ─> 3.2
```

| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| 1.1 | none | 1.3 | |
| 1.2 | none | 1.3 | |
| 1.3 | 1.1, 1.2 | 1.4 | |
| 1.4 | 1.3 | none | ⚠ HITL |
| 2.1 | none | 2.2 | |
| 2.2 | 2.1 | 2.3 | |
| 2.3 | 2.2 | 2.4 | |
| 2.4 | 2.3 | none | |
| 3.1 | none | 3.2 | |
| 3.2 | 3.1 | none | |

## Breaking Change Safety

- 1.2 before 1.3: an agent with the disabled-by-default cron opted in would otherwise dispatch a removed skill. Removing the cron default and deleting the persisted per-agent rows first keeps every intermediate state deployable; removing only the default would leave seeded rows dispatching the removed skill.
- 1.1 before 1.3: the decision note is copied out before its host doc is deleted.
- 2.1 → 2.2 → 2.3 follows consumer-first removal across the published `@app-vitals/agent-*` contract: shipwright stops calling `ctx.transcriptUploader` before the platform removes it, and the runtime stops uploading before the admin routes and table go. 2.2 is a contract removal and 2.3 drops a table; both only after their consumers are gone.
- 2.4 follows 2.3 so the chart values are only removed once nothing renders the env. It also drops the shipwright-side consumers of the removed contract (the `@app-vitals/agent-admin/transcript-config` import in `admin/src/platform-flags.unit.test.ts`, transcript routes in `admin/openapi.json` and `admin-types.ts`, and the transcript cases in `charts/shipwright/tests/admin_platform_flags_off_test.yaml`), so shipwright CI survives the platform bump that follows 2.3.
- 3.1 and 3.2 are additive. Safe to deploy standalone: yes for 1.1, 3.1, 3.2; the rest are removals ordered as above.

## Decision Log

- Variant switch and adherence report made command-generic: dropped. `resolvePhaseCommand` already takes any `LoopPhase`, and `AdherenceCommand` already covers dev-task, patch and review with required-steps tables. New commands add a table, not code.
- 1.2 scope widened (review of #5670): persisted `prompt-audit-maintenance` rows are deleted, not just the default; 1.3 doc/test edits enumerated and estimates raised (1.2 2h to 3h, 1.3 4h to 5h).
- DTA-4.1: not cancelled (already deployed); its code is removed in 1.3.
- No LLM-as-judge: the verdict helper (3.2) is purely statistical over existing run data (Dan: adherence is the explicit measure; a judge would itself need A/B tuning).
- Verdict thresholds (3.2): min 20 runs per arm (matches the old `watch` gate and the cutover note's gate); default regression bar reuses the old watch thresholds (+20% turns/context, -10pt adherence) as starting values, tunable.
- Stored transcripts are deleted by 2.3 (table drop). Approved by Dan; local agent transcripts remain.
- owner: left empty, the initiative task carried no owner.
- Chart version bumps are bot-driven; tasks make no manual bump.
- Not carried: replay evals, prd/plan-session measurement, automation. Separate later initiative, planned from review-trial learnings.

## Pass 2 — 2026-11-29 — specs none (re-plan of task 2.4)

Split of 2.4 so shipwright's "shipwright consumer compat" check on app-vitals/agent#342 (2.3) can go green before 2.3 merges. The merge phase requires every check green, and 2.4 depended on 2.3, so the original ordering deadlocked.

### Design

The compat job packs the PR's `@app-vitals/agent-*` into a scratch shipwright checkout and runs admin-gen, typecheck, seed-dev-agent and `admin/src/platform-migrations.unit.test.ts`. Two shipwright-side pins fail on #342:

- `admin/src/platform-flags.unit.test.ts` imports `parseTranscriptConfig` from `@app-vitals/agent-admin/transcript-config`, which 2.3 removes.
- The migration guard's additive-only check rejects `20261129000000_drop_cron_run_transcripts`. Reviewed destructive migrations are exempt via `REVIEWED_REMOVALS`.

Both are safe to change on shipwright main before the platform bump, so a new task 2.5 does that with no dependency on 2.3.

Not moved into 2.5: `admin/openapi.json` and `admin/src/coding/admin-types.ts` are byte-identity checked against the installed platform version, so they are regenerated by the platform bump PR (`generate:admin-spec` / `generate:admin-types`), not edited by hand. The helm cases in `admin_platform_flags_off_test.yaml` stay with 2.4 because the chart still renders `SHIPWRIGHT_TRANSCRIPT_API_ENABLED` until its values are removed.

### Tasks

| ID | Change |
|----|--------|
| 2.5 (new) | `chore: drop transcript-config consumer and allow the transcript-table drop migration`. Remove the cron-run transcripts entry and import from `platform-flags.unit.test.ts`; add `20261129000000_drop_cron_run_transcripts` to `REVIEWED_REMOVALS` with a comment. Complexity 1, haiku. No dependencies. |
| 2.4 (trimmed) | Chart values, helm tests (including the `admin_platform_flags_off_test.yaml` transcript cases) and docs. Spec/types regeneration rides the platform bump. Depends on 2.3 and 2.5. |

### Dependency Map

| Task | Depends on | Blocks |
|------|-----------|--------|
| 2.5 | none | 2.4 (and unblocks merge of 2.3 via green compat) |
| 2.3 | 2.2 | 2.4; held blocked until 2.5 merges and compat is green |
| 2.4 | 2.3, 2.5 | none |

### Breaking Change Safety

2.5 is test-only on shipwright main: removing a test entry and allow-listing a migration name that does not exist in the installed package yet. Safe to deploy standalone: yes.

### Decision Log

- Spec/types regeneration left to the bump PR rather than hand-edited in 2.5: byte-identity tests would fail on main until the package is bumped.
- New id 2.5 rather than renaming 2.4: keeps existing ids and records stable.
- 2.3 / PR #342 held blocked until 2.5 merges, because the merge phase fails closed on any red check.
