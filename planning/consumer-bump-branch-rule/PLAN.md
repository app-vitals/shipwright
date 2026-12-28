# Plan: consumer-bump-branch-rule

## Pass 1

### Design
- plan-session SKILL.md: extend the pairing/`@released` guidance so a consumer task's branch always comes from the lookup (one sentence). No repo names.
- dev-task: add a generic Step 1 check that, when the acceptance criteria are already satisfied on `origin/main`, the task is closed as done without a PR. Mechanics in references/dev-task/task-lifecycle.md.
- shipwright CLAUDE.md: extend "Planning tasks that depend on `@app-vitals/agent` changes" with the conductor-owned bump rule, the `docs/platform` writer rule and the pure-bump case.

### Tasks
| Task | Depends on |
|---|---|
| consumer-bump-branch-rule-1.1 plan-session: branch from lookup | none |
| consumer-bump-branch-rule-1.2 dev-task: close if already satisfied on main | none |
| consumer-bump-branch-rule-1.3 CLAUDE.md: conductor-owned bump rules | none |

Safe to deploy standalone: yes for all three (additive guidance).
