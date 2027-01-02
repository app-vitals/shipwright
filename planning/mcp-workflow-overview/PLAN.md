# Plan: mcp-workflow-overview

## Design
- Shared source: `plugin-src/shipwright/references/overview-loop.md` holds the shared text (the two concerns and the loop). `overview-plugin.md` adds the plugin's skill lines. Both are generated into the plugin's Claude and Codex trees.
- Plugin: `plugins/shipwright/hooks/hooks.json`, a SessionStart hook with no matcher that prints both files. It names no MCP tool, since the server may not be connected.
- MCP: `createMcpServer` builds `instructions` from the shared file plus lines that depend on the tools that connection is served. A tool it lacks is not named. It never presents a plugin skill as something the reader can run; steps are described as run by an agent or a person.
- `chat_send` description gains one sentence for clients that ignore `instructions`: `New build work starts with the plan-session step: ask the agent to run it rather than to file tasks.`
- Kept in step by tests: each variant is under 2,048 characters, every named tool is listed for that connection, and every named skill exists.
- The MCP image release path filter must include the shared file.

## Overview text
See `overview-draft.md` in this folder.

## Tasks

| Task | Title | Depends on | Hours | Complexity | Model |
|---|---|---|---|---|---|
| mcp-workflow-overview-1.1 | feat: load the Shipwright overview at plugin session start | none | 3 | 3 | sonnet |
| mcp-workflow-overview-1.2 | feat: send the Shipwright overview as MCP server instructions | 1.1 | 3 | 3 | sonnet |
| mcp-workflow-overview-1.3 | fix: say new build work starts with plan-session | none | 1 | 2 | haiku |
| mcp-workflow-overview-1.4 | docs: bring the plugin README up to date | 1.1 | 2 | 3 | sonnet |

All in app-vitals/shipwright, priority medium, no HITL, one PR each.

### 1.1
- The shared and plugin source files hold the approved text in `overview-draft.md`; generated copies are committed and `check:plugin` passes.
- The session-start text names no MCP tool, since the MCP server may not be connected.
- A new Claude Code session receives the text, including a headless `claude -p` run. The PR records the evidence.
- The PR records how Codex treats the hook (plugin hooks need the user's trust) and that the Codex package check passes.
- Tests: add a unit content test for the plugin text: under 2,048 characters, no MCP tool name, every named skill exists. Nothing retired.
- Safe to deploy standalone: yes. Reaches plugin users on merge.

### 1.2
- `instructions` is built from the shared file and the tools the connection is served, matching `overview-draft.md`: read and chat, read only (service token, stdio, no chat grant), and chat only (account owner or member).
- A tool the connection does not have is not named, and no plugin skill is presented as something the reader can run.
- `chat_send` description carries the one sentence; `docs/mcp-tools.md` is regenerated.
- A change to the shared file releases a new MCP server image (`.github/workflows/release.yml` path filter).
- Pattern mcp-tools-no-filter-or-page: MCP tools do not filter or page rows the task-store API already returned.
- Pattern task-store-client-factory: do not construct a task-store client inline.
- Pattern task-state-classify-single-home and task-column-bucket-single-home: do not redefine these. Canonical home: task-store/src/task-state.ts.
- Tests: add a smoke test for each connection kind (read and chat; service token; stdio; signed in without chat grant; chat only; no tools) asserting every tool name in `instructions` is in that connection's `tools/list`, and the length limit. Nothing retired.
- Safe to deploy standalone: yes (additive).

### 1.3
- `task-store` description no longer invites appending build tasks; its append section says build work goes through plan-session and the API is for records filed by patrols and other automation.
- `plan-session` description says it is the way new work becomes tasks.
- The user guide no longer suggests filing a single task with `POST /tasks` instead of planning.
- Callers of the append path (skills that file tasks) still work: list them in the PR.
- Tests: no new test (wording only); existing content and generator checks pass.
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
