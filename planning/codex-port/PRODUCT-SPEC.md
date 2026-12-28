# Product Spec: Claude plugin health (roadmap phase P0)

Roadmap: [`ROADMAP.md`](./ROADMAP.md), phase P0 of the Codex port. This is spec 1 of session `codex-port`; later phases add `SPEC-0002.md` and so on.

## Problem

Before porting the plugins to Codex, fix the problems they have on Claude Code today, so the
port starts from a clean baseline and knows what it has to preserve.

1. The `agent` repo's plugin marketplace is at `plugins/.claude-plugin/marketplace.json`, not at
   the repo root. Claude Code expects `.claude-plugin/marketplace.json` at the root, and an
   open Claude Code issue (anthropics/claude-code#116225) reports that a marketplace elsewhere
   installs successfully and then fails to load. The `agent-platform` plugin also fails to load
   in Anthropic's web plugin loader.
2. `claude plugin update` can report "already at the latest version" when its marketplace
   refresh failed (anthropics/claude-code#94516). Agents that update plugins at setup keep stale
   plugin content with a success log.
3. `plugins/shipwright/commands/references/escalation-pattern.md` is a shared reference doc, but
   it sits under `commands/`, so Claude Code registers it as the slash command
   `shipwright:references:escalation-pattern`.
4. The `agent-platform` plugin has no icon and no README, which `claude plugin validate` flags
   for plugin directory submission.

## Out of scope

- The plugin-root `plugins/shipwright/CLAUDE.md` warning (contributor design constitution, kept).
- The missing plugin version in the shipwright plugin (a CI test requires it to stay removed).
- Issues triaged as not affecting us: #105549, #95175, #102149.
- Any Codex work.

## Success criteria

- `claude plugin validate` on the `agent` repo root and on `plugins/agent-platform` passes with
  no warnings.
- `claude plugin validate plugins/shipwright` lists no `shipwright:references:escalation-pattern`
  command.
- The baked image marketplace still registers and installs `agent-platform@app-vitals-agent`.
- After `claude plugin update`, setup reads back the installed version and logs a warning when
  the refresh failed or the version did not change.

## Repos

- `app-vitals/shipwright` (home): escalation-pattern move, plan and roadmap docs.
- `app-vitals/agent`: marketplace move, icon and README, update read-back.
