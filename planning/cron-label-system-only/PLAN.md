# Plan: cron-label-system-only

`cron:<id>` PR labels must exist only for system crons (ids registered in
`DEFAULT_SYSTEM_CRONS`, e.g. `security-patrol`, `test-readiness`, `docs-freshness`).

## Findings
- The cron-pr-labels spec (planning/cron-pr-labels/PRODUCT-SPEC.md) put cron labeling in the agent PR
  reconciler and ruled prompt edits out of scope. #5838 later added creation-time `cron:<originRef>`
  labeling to the dev-task prose, which the agent follows loosely.
- Result: PR #5884 (RDY-12.6, `originKind: document`) and ~17 others (#5840-#5884) carry cuid
  `cron:` labels, including tasks with a null `originKind`.
- System-cron ids live in `DEFAULT_SYSTEM_CRONS` (`task-store/src/system-cron-service`).

## Design
1. Remove the creation-time cron label from dev-task (keep the plain `shipwright` label).
2. The reconciler (`agent/src/coding/pr-cron-labels.ts`) is the only cron labeler: it adds
   `cron:<id>` only for `originKind == "cron"` and a system-cron `originRef`, and strips
   non-qualifying `cron:*` labels from open task-linked PRs.
3. One-off cleanup of leaked `cron:<cuid>` repo labels.

## Tasks
| ID | Title | Deps |
|----|-------|------|
| cron-label-system-only-1.1 | fix: stop dev-task labeling PRs with cron:<id> at creation | none |
| cron-label-system-only-1.2 | fix: reconciler labels cron PRs only for system crons and strips the rest | none |
| cron-label-system-only-1.3 | chore: delete leaked cron:<cuid> labels (HITL) | 1.1, 1.2 |

Dependency graph: 1.1 and 1.2 run independently, then 1.3.

Safe to deploy standalone: yes for all.
