# Plan: mcp-workflow-overview

## Design
- Shared source: `plugin-src/shipwright/references/overview-loop.md` holds the shared text (the two concerns and the loop). `overview-plugin.md` adds the plugin's skill lines. Both are generated into the plugin's Claude and Codex trees.
- Plugin: `plugins/shipwright/hooks/hooks.json`, a SessionStart hook with no matcher that prints both files. It names no MCP tool, since the server may not be connected.
- MCP: `createMcpServer` builds `instructions` from the shared file plus lines that depend on the tools that connection is served. A tool it lacks is not named. It never presents a plugin skill as something the reader can run; steps are described as run by an agent or a person.
- `chat_send` description gains one sentence for clients that ignore `instructions`: `New build work starts with the plan-session step: ask the agent to run it rather than to file tasks.`
- Kept in step by tests: each variant is under 2,048 characters, every named tool is listed for that connection, and every named skill exists.
- The MCP image release path filter must include the shared file.

## Overview text
```
=== full (read + chat) (1013)
Shipwright has two concerns: the Shipwright loop, and agent operations.

1. The Shipwright loop: how work gets built.
- New features start with prd, which ends in a spec or a roadmap.
- All new work goes through plan-session, which creates the tasks. Build tasks are not filed directly.
- The loop then runs dev-task, review, patch and merge (merge is opt-in). Running plan-session inside the loop is experimental.
- Each step is run by an agent or a person.

2. Agent operations: how work is going and how to improve it.
- Progress: sessions_list, session_get, tasks_list, task_get, prs_list, pr_get.
- Blocked or stuck: blocked_overview.
- Metrics and outcomes: metrics_catalog, metric_get, perfect_pr, review_findings, adherence_trend, adherence_explain, adherence_skipped, adherence_run.
- Patrol tasks waiting for a person are handled by the system-cron-triage step.
- Learnings are captured by the learn and learn-dream steps.
To have a step run, ask an agent with chat_agents_list, chat_send and chat_wait.

=== read only (1012)
Shipwright has two concerns: the Shipwright loop, and agent operations.

1. The Shipwright loop: how work gets built.
- New features start with prd, which ends in a spec or a roadmap.
- All new work goes through plan-session, which creates the tasks. Build tasks are not filed directly.
- The loop then runs dev-task, review, patch and merge (merge is opt-in). Running plan-session inside the loop is experimental.
- Each step is run by an agent or a person.

2. Agent operations: how work is going and how to improve it.
- Progress: sessions_list, session_get, tasks_list, task_get, prs_list, pr_get.
- Blocked or stuck: blocked_overview.
- Metrics and outcomes: metrics_catalog, metric_get, perfect_pr, review_findings, adherence_trend, adherence_explain, adherence_skipped, adherence_run.
- Patrol tasks waiting for a person are handled by the system-cron-triage step.
- Learnings are captured by the learn and learn-dream steps.
This connection cannot message agents, so a person asks an agent to run a step.

=== chat only (790)
Shipwright has two concerns: the Shipwright loop, and agent operations.

1. The Shipwright loop: how work gets built.
- New features start with prd, which ends in a spec or a roadmap.
- All new work goes through plan-session, which creates the tasks. Build tasks are not filed directly.
- The loop then runs dev-task, review, patch and merge (merge is opt-in). Running plan-session inside the loop is experimental.
- Each step is run by an agent or a person.

2. Agent operations: how work is going and how to improve it.
- Progress, blocks and outcomes: ask an agent.
- Patrol tasks waiting for a person are handled by the system-cron-triage step.
- Learnings are captured by the learn and learn-dream steps.
To have a step run, ask an agent with chat_agents_list, chat_send and chat_wait.

=== no tools (742)
Shipwright has two concerns: the Shipwright loop, and agent operations.

1. The Shipwright loop: how work gets built.
- New features start with prd, which ends in a spec or a roadmap.
- All new work goes through plan-session, which creates the tasks. Build tasks are not filed directly.
- The loop then runs dev-task, review, patch and merge (merge is opt-in). Running plan-session inside the loop is experimental.
- Each step is run by an agent or a person.

2. Agent operations: how work is going and how to improve it.
- Patrol tasks waiting for a person are handled by the system-cron-triage step.
- Learnings are captured by the learn and learn-dream steps.
This connection cannot message agents, so a person asks an agent to run a step.

=== plugin (784)
Shipwright has two concerns: the Shipwright loop, and agent operations.

1. The Shipwright loop: how work gets built.
- New features start with prd, which ends in a spec or a roadmap.
- All new work goes through plan-session, which creates the tasks. Build tasks are not filed directly.
- The loop then runs dev-task, review, patch and merge (merge is opt-in). Running plan-session inside the loop is experimental.
- Each step is run by an agent or a person.

2. Agent operations: how work is going and how to improve it.
- Progress: task-store and pull-requests.
- Blocked or stuck: unblock and investigate-stuck.
- Patrol tasks waiting for a person: system-cron-triage.
- Learnings: learn and learn-dream.
The steps named here are skills in this plugin: run one, or ask an agent to.
```

## Tasks

| Task | Title | Depends on | Hours | Complexity | Model |
|---|---|---|---|---|---|
| mcp-workflow-overview-1.1 | feat: load the Shipwright overview at plugin session start | none | 3 | 3 | sonnet |
| mcp-workflow-overview-1.2 | feat: send the Shipwright overview as MCP server instructions | 1.1 | 3 | 3 | sonnet |
| mcp-workflow-overview-1.3 | fix: say new build work starts with plan-session | none | 1 | 2 | haiku |
| mcp-workflow-overview-1.4 | docs: bring the plugin README up to date | 1.1 | 2 | 3 | sonnet |

All in app-vitals/shipwright, priority medium, no HITL, one PR each.

### 1.1
- The shared and plugin source files hold the text under Overview text; generated copies are committed and `check:plugin` passes.
- The session-start text names no MCP tool, since the MCP server may not be connected.
- A new Claude Code session receives the text, including a headless `claude -p` run. The PR records the evidence.
- The PR records how Codex treats the hook (plugin hooks need the user's trust) and that the Codex package check passes.
- Tests: add a unit content test for the plugin text: under 2,048 characters, no MCP tool name, every named skill exists. Nothing retired.
- Safe to deploy standalone: yes. Reaches plugin users on merge.

### 1.2
- `instructions` is built from the shared file and the tools the connection is served, matching the text under Overview text: read and chat, read only (service token, stdio, no chat grant), chat only (account owner or member), and no tools (account owner or member who is served no chat tools).
- A tool the connection does not have is not named, and no plugin skill is presented as something the reader can run.
- `chat_send` description carries the one sentence; `docs/mcp-tools.md` is regenerated.
- A change to the shared file releases a new MCP server image (`.github/workflows/release.yml` path filter).
- Pattern mcp-tools-no-filter-or-page: MCP tools do not filter or page rows the task-store API already returned.
- Pattern task-store-client-factory: do not construct a task-store client inline.
- Pattern task-state-classify-single-home and task-column-bucket-single-home: do not redefine these. Canonical home: task-store/src/task-state.ts.
- Tests: add a smoke test for each connection kind (read and chat; service token; stdio; signed in without chat grant; chat only; no tools) asserting that `client.getInstructions()` equals the matching variant under Overview text (written out as expected text in the test, not rebuilt with the production builder), that every tool name in it is in that connection's `tools/list`, and the length limit. In `release.content.test.ts`, give `mcp-server` its own expected path filter that includes the shared overview file, still asserted with `toEqual`; the other services keep their current one. Nothing retired.
- Safe to deploy standalone: yes (additive).

### 1.3
- `task-store` description no longer invites appending build tasks; its append section says build work goes through plan-session and the API is for records filed by patrols and other automation.
- `plan-session` description says it is the way new work becomes tasks.
- The user guide no longer suggests filing a single task with `POST /tasks` instead of planning.
- Callers of the append path (skills that file tasks) still work: list them in the PR.
- The two published pages that say "append new tasks" for `task-store` match the new description: `site/src/content/docs/agent-skills.mdx` and `site/src/content/docs/the-plugin.mdx`. Both are edited by hand, not generated.
- Tests: no new test. In `plugins/shipwright/skills/task-store/SKILL.content.test.ts`, change the `append new tasks` description assertion to the new wording. Keep the `### Append new tasks` heading, which the same file slices on. Other content and generator checks pass.
- Safe to deploy standalone: yes.

### 1.4
- No `/dev-loop`, `dev-task --merge` or `*_Task_Breakdown.md` flow remains as current behaviour.
- Pipeline, command table and planning folder match the current skills and the overview, including the session-start hook.
- Every command named exists under `plugins/shipwright/skills/`.
- Tests: no new test (docs only); existing plugin content tests pass.
- Safe to deploy standalone: yes.

## Dependency map

    1.1 ─┬─ 1.2
         └─ 1.4
    1.3

## Not carried
- `ADOPTION-ROADMAP.md`, `TESTING.md` and `plan.md` in the plugin also mention dev-loop. They are not loaded by anything and are left for separate cleanup.

## Decision Log
- Plugin load: SessionStart hook, every session.
- Text per connection: shared core; each connection names only the tools it has (approval condition).
- Plugin text names skills only, and MCP text does not present skills as runnable (approval condition).
- Grouping: loop and agent operations, as approved. `task-store` and `pull-requests` cover Progress in the plugin text.
- `chat_send` sentence: included.
