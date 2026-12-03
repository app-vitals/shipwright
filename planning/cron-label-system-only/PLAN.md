# Plan: cron-label-system-only

`cron:<id>` PR labels must exist only for system crons (ids registered in
`DEFAULT_SYSTEM_CRONS`, e.g. `security-patrol`, `test-readiness`, `docs-freshness`).

## Findings
- PR #5884 (task RDY-12.6, `originKind: document`, `originRef` = plan document id) carries
  `cron:cmwzr5jo500bc01s6w5oa6osl`, applied at PR creation (same second as `shipwright`).
- ~17 PRs (#5840–#5884) carry cuid `cron:` labels. Tasks for `cmwzr5jo…` are all `document`
  origin; tasks for `cmu36yfg…` / `cmrchtve…` have a null `originKind`.
- The reconciler (`agent/src/coding/pr-cron-labels.ts`) only labels `originKind === "cron"`, and
  the dev-task prose (`references/dev-task/push-and-ci.md`) says the same, so neither explains
  these labels. The creation-time label comes from a path not yet identified (prose followed
  loosely by the agent, or a cron prompt carrying its own id). Task 1.1 pins it down.
- System-cron ids live in `DEFAULT_SYSTEM_CRONS` (`task-store/src/system-cron-service`).

## Design
1. Single decision function `cronLabelFor({originKind, originRef})` → label name or null; true only
   for `originKind === "cron"` and `originRef` in the system-cron id set. Exposed as a script
   dev-task calls (no prose decision).
2. Reconciler uses the same function and also removes `cron:*` labels from open PRs that should
   not have them.
3. One-off cleanup of leaked `cron:<cuid>` labels in the repo.

## Tasks
| ID | Title | Deps |
|----|-------|------|
| cron-label-system-only-1.1 | fix: gate cron PR labels on system-cron ids via a shared helper | — |
| cron-label-system-only-1.2 | fix: reconciler strips cron labels that fail the system-cron check | 1.1 |
| cron-label-system-only-1.3 | chore: delete leaked cron:<cuid> labels (HITL) | 1.2 |

Dependency graph: 1.1 → 1.2 → 1.3

Safe to deploy standalone: yes for all (additive helper; label removal only touches non-system `cron:` labels).
