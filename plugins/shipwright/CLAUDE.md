# Shipwright Plugin — Design Constitution

This file is the design constitution for the Shipwright plugin. Before modifying any skill
file, evaluate the change against the principles below. Any change that violates a principle
needs an explicit justification and a corresponding update to the principle itself.

**Terminology note:** every workflow unit (`dev-task`, `review`, `patch`, `merge`,
`plan-session`, ...) is implemented as a skill (`skills/<name>/SKILL.md`). This
document uses "skill" as a conceptual label for any invocable workflow unit.

---

## Authoring plugin markdown (`plugin-src/`)

Plugin markdown is **edited in `plugin-src/shipwright/`** (`agents/`, `references/`, `skills/`),
never in `plugins/shipwright/`. The mapping from each source tree to its output
directory lives in `plugin-src/plugin-gen.json`.

Workflow: edit the source, run `bun run generate:plugin` to regenerate `plugins/shipwright/`, then
commit the source and the regenerated output together. `bun run check:plugin` reports stale,
missing or orphan output without writing anything. CI's drift gate (the "Check generated plugin
files are current" step in the `ci` job of `.github/workflows/ci.yml`) reruns `generate:plugin`
and fails if `plugins/shipwright` differs from what is committed.

The `codex` target also writes `plugins/shipwright/codex/` (skills, agents as skills, references), plus each
skill's `agents/openai.yaml` (display metadata, and `allow_implicit_invocation: false` for the explicit-only
skills listed in `scripts/codex-metadata.ts`). The Codex forbidden-string check is hard: the baseline
`plugin-src/codex-forbidden-baseline.json` is empty and must stay so, so any Claude-only string in the Codex
rendering fails CI. Fix the source (use a tag or a per-target fragment), never the baseline. Every skill source needs a `name:` frontmatter line equal to its directory,
which Codex requires. The package manifest is `.codex-plugin/plugin.json` and the marketplace is the repo-root
`.agents/plugins/marketplace.json`; both are versionless like the Claude ones. CI's `codex-package` job installs
the package with the real Codex CLI, run via `bunx` at the `CODEX_VERSION` pinned in that job (Renovate-managed).

### Contributing to the Codex target

Install for manual testing: `codex plugin marketplace add app-vitals/shipwright`, then
`codex plugin add shipwright@shipwright`. Skills are invoked by name (`$shipwright:dev-task <id>`) or via `/skills`,
not `/shipwright:dev-task`; the `{% cmd %}` tag renders the right form per target.

1. Edit only `plugin-src/shipwright/` (and fragments, below); never `plugins/shipwright/`.
2. Where wording or a tool construct differs per target, add a fragment with the same name in both
   `plugin-src/fragments/claude/` and `plugin-src/fragments/codex/` and reference it with `{% include <name> %}`.
3. Run `bun run generate:plugin`; commit source and regenerated output (including `codex/`) together.
4. The forbidden-string check must report nothing: fix the source, never `codex-forbidden-baseline.json`.

Source files use a closed set of four `{% %}` tags; any other `{%` is a generator error:

- `{% plugin_root %}` renders the target's plugin root (Claude: `${CLAUDE_PLUGIN_ROOT}`).
- `{% config_dir %}` renders the target's config directory (Claude: `.claude/shipwright`).
- `{% cmd <plugin>:<name> %}` renders the target's command form (Claude: `/<plugin>:<name>`).
- `{% include <name> %}` inlines `plugin-src/fragments/<target>/<name>.md`, rendered in place.

Per-target fragments live under `plugin-src/fragments/<target>/`: `claude` (`plugin-src/fragments/claude/`)
holds one fragment per tool-specific construct, and `codex` (`plugin-src/fragments/codex/`) holds the Codex
counterparts (native Codex wording; every fragment must exist in both directories). Do not write
target-specific literals into source; use a tag so the output stays correct for every target.

---

## Independence Principles

Shipwright skills are designed to operate without requiring preconditions set by other
skills. `dev-task`, `review`, `patch`, and `merge` are explicit-target-only executors —
each requires an explicit argument (a task id for `dev-task`; an `org/repo#number` PR for
`review`/`patch`/`merge`) and responds `[silent]` and stops immediately if invoked with no
argument. `plan-session` (PDR-4.1) is the fifth loop-dispatched phase and carries the same
no-argument `[silent]` guard, but it is not *purely* explicit-target-only: invoked by a human
with a single `session` argument it auto-detects `repo` via `git remote get-url origin` and
waits for confirmation. Under `--autonomous` — the only mode `loop-orchestrator.ts` ever
dispatches, as `/shipwright:plan-session {repo} {session} --autonomous {task-id}` — both
`repo` and `session` are always passed explicitly by the dispatcher and that auto-detect path
must not run. None of the five self-scans or discovers its own work. Candidate selection
happens once, upstream, before any of these commands is even dispatched (see "Candidate Selection"
below); what each command does independently of the others is re-validate the *current
state* of its named target against live GitHub/task-store data rather than trusting stale
state — not discover the target itself.

### 1. GitHub is the Source of Truth

Skills query GitHub directly for PR state, CI status, authorship, and review decisions.
Local state files are a cache — a convenient shortcut when available, but never
load-bearing.

Applies to: **review**, **merge**, **patch**, **dev-task**

### 2. Task Store PR Record Is the Dedup Source

The task store `PullRequest` record (accessible via `GET /prs?repo=X`) is the source of
truth for review deduplication. `reviewedCommitSha` on the record is compared to the current
`headRefOid` from GitHub to detect "new commits since last review" without re-fetching
history. `commitSha` is a separate claim-lock field — it is overwritten on every claim
(including by later `patch`/`merge` claims on the same PR) and is not safe to use for
review dedup. Skills must not fail or behave incorrectly when no PR record exists — a
missing record means the PR has not been reviewed yet and should be treated as eligible.

Local files (`state/reviews/PR_REVIEW_{pr}.md`, `state/reviews/pr_review_{pr}.json`) hold
the review narrative (findings, verdict, inline comments) for posting to GitHub. They are
written by `/shipwright:review` and consumed by `/shipwright:review-staged`. They are not
dedup state — the task store record owns that.

Applies to: **review** (dedup by `reviewedCommitSha`), **review-staged** (stale check via
`reviewedCommitSha` vs current `headRefOid`), **merge** (falls back to
`gh pr view --json reviewDecision` when no task store APPROVE record exists)

### 3. A PR Created Outside Shipwright Is Fully Serviceable

A PR opened by hand — directly via `gh pr create`, the GitHub UI, or any other tool — is
fully serviceable by Shipwright. It can be reviewed, patched, and merged without any
prior setup. The skills discover the PR from GitHub and treat it identically to a PR they
created. No skill requires the PR to have been opened by `dev-task` or any other Shipwright
command.

**Scope note:** `review` is explicit-target-only — the caller (loop orchestrator or a human)
always names a specific PR (`org/repo#number`); there is no self-scan/queue-building mode.
Any PR is serviceable when named this way, regardless of author — it is not limited to PRs
authored by the authenticated user. `patch` and `merge` are scoped to the authenticated
user's own open PRs (matching by PR author), because they take write actions (pushing fixes,
merging) that should only be performed on PRs the agent owns. `patch`'s scope is additionally
config-driven: a PR authored by an entry in the agent's configured `patchAuthorAllowlist` is
also in scope, on top of (not instead of) the agent's own PRs.

Applies to: **review**, **patch**, **merge**

### 4. Manual Human Actions Do Not Break Automation

Manual actions taken outside of Shipwright — a human approving a PR on GitHub, merging a
branch, pushing a fix, or resolving review comments directly — must not break automation.
Each skill checks current state at runtime rather than trusting the state it last recorded.

Applies to: **review** (re-checks headRefOid before re-posting), **merge** (checks live
reviewDecision and CI before merging), **patch** (re-queries review threads and CI before
applying fixes)

### 5. No Skill Depends on Another Having Run First

Skills do not require preconditions set by other skills. `merge` does not require `review`
to have run first. `patch` does not require `dev-task` to have run first. `review` does not
require `plan-session` to have produced a task first. This is no longer about skills
self-discovering inputs in any order, though — `dev-task`, `plan-session`, `review`, `patch`,
and `merge` are dispatched with an explicit, already-selected target (a task id, a
repo/session pair, or a PR), chosen either by a human invoking the command directly or by the
`shipwright-loop` cron's `loop-orchestrator.ts`, which merges candidates from `agent/src`'s
per-phase qualification functions (`check-dev-task.ts`, `check-plan.ts`, `check-review.ts`,
`check-patch.ts`, `check-merge.ts`) and picks exactly one winning item via
`work-selector.ts`'s `selectNextWorkItem` (strict age-based FIFO). What "no dependency between
skills" means in practice: none of the five
commands' *qualification logic* depends on another command's prior run — a PR can be
`merge`d without `review` having produced task-store state first, as long as it is
independently approved and green on GitHub.

Applies to: **all skills** — review, merge, patch, dev-task, plan-session, research,
prd, refresh-plan

### 6. Skills Are Idempotent

Running the same skill twice against the same PR is idempotent — it produces the same
observable outcome. A second `review` run on an unchanged PR posts nothing (same
headRefOid already recorded). A second `merge` run on an already-merged PR detects the
merged state and exits cleanly. A second `dev-task` run on a `pr_open` task does not open
a duplicate PR.

Applies to: **all skills** — review, merge, patch, dev-task

---

## Candidate Selection Contract

Selection of *what* to work on no longer happens inside `dev-task`, `plan-session`, `review`,
`patch`, or `merge` themselves. It happens once, upstream, in `agent/src`'s native TypeScript
candidate providers — `check-dev-task.ts` (`getDevTaskCandidates`), `check-plan.ts`
(`getPlanCandidates`), `check-review.ts` (`getReviewCandidates`), `check-patch.ts`
(`getPatchCandidates`), and `check-merge.ts` (`getMergeCandidates`). The `shipwright-loop`
cron's `loop-orchestrator.ts` calls the providers for every enabled phase each tick, merges
their results, and picks exactly one winning item via `work-selector.ts`'s
`selectNextWorkItem` (strict age-based FIFO across task and PR candidates, no phase-priority
bias). It then dispatches the one matching one-shot command with the winning item's target
embedded directly in the prompt — e.g. `/shipwright:dev-task {task-id}`,
`/shipwright:review {org/repo#number}`, or, for the plan phase,
`/shipwright:plan-session {repo} {session} --autonomous {task-id}`.

Two of the five providers return **task** candidates (`check-dev-task.ts` and
`check-plan.ts`); the other three return **PR** candidates. Both task lists are merged into a
single pool before selection, deduped by task id with the `phase: "plan"`-tagged copy winning.
The dedupe is a **defensive backstop, not a required workaround**: `check-plan.ts` asks for
`?kind=prd&status=pending` (TKD-1.3 dropped the legacy `autonomousPlanSession` boolean this query
used to send during TKD-1.1's transition window; `kind: "prd"` is now the only spelling), and
`check-dev-task.ts`'s `?ready=true` already excludes the `kind: "prd"` slice server-side
(task-store's `ready.ts`), so the two pools don't overlap in practice. It's kept because that
guarantee lives one deploy away — an agent binary running against a task-store version skew, or a
task whose `kind` was written inconsistently, can still surface the same task from both providers,
and the two copies' identical `createdAt` would otherwise let the untagged dev-task copy win the
FIFO tie.

**The plan phase is double-gated.** Unlike the other four, `check-plan.ts` is only called
when BOTH the `shipwright-plan` manifest cron toggle AND the
`SHIPWRIGHT_AGENT_AUTONOMOUS_PLAN_SESSION_ENABLED` env var are on. With the env var unset the
plan branch is structurally unreachable and a tick behaves exactly as it did pre-PDR-4.1.

### Rules

**The `agent/src` candidate providers are authoritative on what qualifies.**
This is not a best-effort pre-filter the invoked command can override — there is no
second, independent qualification pass inside the command. By the time
`/shipwright:dev-task {id}` or `/shipwright:review {pr}` runs, the item has already been
selected. The command does not re-run candidate qualification logic.

**The command re-validates current-state safety immediately before acting — not
requalification.** Time passes between selection and dispatch (the Claude session has to
spin up), so live state can change. `dev-task`'s Step 2 performs an atomic claim
(`POST /tasks/{id}/claim`, which 409s if another agent claimed the task since selection).
`review`, `patch`, and `merge` re-check live GitHub state — mergeability, CI status, review
decision — before taking a write action. This check is narrow: it confirms the target is
still safe/current to act on, it does not re-decide whether the target qualifies in the
first place.

**When a provider's qualification logic changes, the corresponding command's Arguments/Step
0-2 assumptions should be reviewed.** If `check-merge.ts` adds a new qualification
requirement, `merge.md`'s current-state re-validation should be checked to make sure it
still makes sense against the new qualification bar.

**Selection and dispatch are both driven by explicit targets, human or automated.** A human
can also invoke any of the five commands directly with an explicit target (a task id, a
repo/session pair, or a PR) — the Independence Principles above still apply to that path. The
only thing that no longer exists is a mode where the command scans for its own candidates.

---

## Phase-First, Promote-When-Proven

**New business logic defaults to phase-owned code.** Logic that decides what a phase does
belongs to that phase: its skill in `skills/`, its candidate provider in `agent/src`
(`check-*.ts`), or a dedicated phase-owned module. It does not go into `loop-orchestrator.ts`
by default. The orchestrator is the shared dispatch spine; phase decisions written into it
couple every phase to one phase's rules.

**Promotion requires proof across phases.** Logic moves into `loop-orchestrator.ts` only after
it has proven useful across two or more phases, and what moves is a generic, phase-agnostic
capability, not a phase-specific decision. Until then it stays with the phase, even if a second
phase is already planned.

**Worked example: the required-dispatch gate.**
- The generic post-run evaluation hook (telemetry -> pass / miss / exempt) is a legitimate
  shared capability. Every gated phase needs the same evaluation, so it may live in the
  orchestrator path.
- What a miss means, and what to do about it (dismiss a review, hold a PR, mark blocked), is
  phase-specific. It stays in `check-review.ts` / `check-merge.ts` or a dedicated phase-owned
  reaction module, and is never written inline into `loop-orchestrator.ts`.
- A miss never adds a hold state of its own. It blocks the item through the one blocking
  mechanism below: a task gets `status: blocked`, a PR gets `blocked=true`, each with a
  `blockedReason` such as `gate: dev-task missing <types>`.

---

## Single Blocking Mechanism

**Tasks and PRs have exactly one way to be stopped from dispatch: blocked.** A task is blocked
with `status: blocked` and a `blockedReason`; a PR is blocked with `blocked=true` and a
`blockedReason`. Both are cleared the same way, via `/unblock`. No feature may add a parallel
hold, pause, or freeze state (a new column, field, or status that keeps an item out of
dispatch). Reuse `blocked` and give it a distinct `blockedReason` prefix instead.

**Which flag, which record.** `hitl` is intentional, human-executed work and exists only on a task. `blocked` means the automation cannot move forward; it goes on a task or a PR, whichever work item the command or skill is operating on: patch, merge and review block the PR; dev-task, plan-session and dev-command block the task.

**Every block says why.** Each block instruction sends `reasonCode` with its `blockedReason`, using
a code from `task-store/src/reason-code.ts`. A fixed reason text takes the code the task store would
parse from it. A reason no code covers sends `other` with reason text of at least 20 characters;
`other` is in category `unnamed`, so it shows what to name next. Nothing is refused for a missing
code. `task-store/src/reason-code-instructions.content.test.ts` fails on an instruction without one,
and the `unblock` skill's tables are generated from the code table
(`bun run generate:unblock-table && bun run generate:plugin`).

`hitl` is a separate concept: it marks work that needs a human to execute it. It is not a
second way to block, and does not replace `blocked`.

Worked example: the required-dispatch gate originally added a hold field on the PR. It
was removed in favor of `blocked=true` with a `gate:` `blockedReason`, so `/unblock` and every
candidate provider already handle it.

---

## System Cron Changes

System crons are the crons declared by a specialty's defaults — for the `coding` type, the `crons` array in `admin/src/coding/coding-specialty-defaults.ts`, supplied through the coding admin extension's `specialtyDefaults()` hook — they cover both the core shipwright loop (dev-task, plan, review, patch, merge) and maintenance tasks (entropy patrol, docs freshness, etc.). Those defaults are the source of truth: `AgentCronJobService.reconcileSystemCrons()` resolves an agent's `specialty` to them through the extension hook and seeds/updates each agent's system crons from it. When a shipwright change adds, removes, or restructures any system cron, flag two questions during planning:

1. **Backward compatibility.** Will existing agents break when the new code ships but before their crons are updated? If yes, the PR needs a migration path baked in (flag, fallback, graceful no-op) so agents degrade cleanly rather than silently error.

2. **Agent migration.** Which agents are running the old cron pattern and need to be updated? There is no automated migration tooling yet — plan how the rollout will happen before committing to the change.

**New system crons always ship disabled.** Any cron added to the coding defaults' `crons` array must have `enabled: false`. Enable it per-agent when ready. This avoids new crons firing unexpectedly on agents that haven't opted in. The exception is crons explicitly replacing a prior cron — but even then, add disabled, verify, then enable and disable the old one.

**dev-task, plan, review, patch, and merge are phases dispatched by `shipwright-loop`, not independent self-discovering crons.** `shipwright-dev-task`, `shipwright-plan`, `shipwright-review`, `shipwright-patch`, and `shipwright-merge` are declared in the coding specialty defaults' `crons` array with `parentCron: "shipwright-loop"` (see `admin/src/coding/coding-specialty-defaults.ts`). `shipwright-loop`'s `loop-orchestrator.ts` is the sole dispatcher — see the Candidate Selection Contract above: it calls each phase's candidate provider every tick, merges the results, picks exactly one winning item via `selectNextWorkItem`, and runs the one matching command with the target embedded. `dev-task`, `review`, and `patch` ship `enabled: true` by default; `merge` and `plan` ship `enabled: false` (explicit opt-in), and `plan` additionally requires the `SHIPWRIGHT_AGENT_AUTONOMOUS_PLAN_SESSION_ENABLED` env var. None of the five scans for its own candidates.

---

## Environment Variables

See [`docs/configuration.md`](../../docs/configuration.md) for the full reference — plugin env vars (`SHIPWRIGHT_REPO_DIR`, `SHIPWRIGHT_WORKTREE_DIR`, task-store vars, etc.), agent env vars, and policy config.
