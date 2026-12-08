# Plan: default-agent-type-coding

## Pass 1 — 2026-12-08

### Problem
The admin new-agent form preselects `specialist` even when the configured default type is `coding`
(`SHIPWRIGHT_DEFAULT_AGENT_TYPE`, set to `coding` by this repo's `admin/src/main.ts`).
`SpecialtyTypes.listTypes()` always lists `specialist` first and `renderNewLocalAgentPage()` emits plain
`<option>` tags with no `selected`, so the browser picks the first option.

### Design
- `SpecialtyOption` gains an optional `isDefault`; `listTypes()` sets it on the option matching the configured default.
- `renderNewLocalAgentPage()` adds `selected` to the `<option>` whose `isDefault` is true (no change when none is).
- Option order is unchanged, so API consumers of `listTypes()` see no difference.
- Producer lives in `app-vitals/agent`. Shipwright consumes it through the existing `Bump Agent` workflow,
  which re-pins `@app-vitals/agent-*` and merges its own PR after each platform release, so no consumer task is queued.

### Findings
- No chart in this repo sets `SHIPWRIGHT_DEFAULT_AGENT_TYPE`; the deployed admin relies on the `coding` default in code. No config change is needed.
- `@released` gating is not used: only 1 of 200 tasks in `app-vitals/agent` carries a `releasedAt`.

### Tasks
| Task | Repo | Depends on | HITL |
|---|---|---|---|
| default-agent-type-coding-1.1 | app-vitals/agent | — | |

Safe to deploy standalone: yes (additive optional field, no renames or removals).

### Dependency Map
[START]
  └─ default-agent-type-coding-1.1: preselect the configured default type in the new-agent form (no deps)
