# Roadmap: Codex port (session `codex-port`)

Goal: run the Shipwright pipeline (the `shipwright` plugin) and the agent platform on OpenAI
Codex as well as Claude Code, from one source of truth.

This is a high-level roadmap. Every phase is planned as a pass of this one session (`codex-port`), appended to `PLAN.md`, with its spec beside it (`PRODUCT-SPEC.md` is spec 1, then `SPEC-0002.md` and so on) and its tasks using the `codex-port-N.M` id stem, milestones continuing across passes. Each phase does its own research and architecture design, and writes an ADR in
`docs/adr/` only when a decision needs one.

Home repo: `app-vitals/shipwright`. Target repos: `app-vitals/shipwright`, `app-vitals/agent`.

## Research findings used to shape the phases

Codex facts below come from OpenAI's docs as of 2026-12-19. They are inputs for phase research,
not settled design.

### Codex capabilities

- Skills: `SKILL.md` with `name` and `description`, scanned from `.agents/skills`. Since CLI
  0.176 descriptions are left out of the skill list by default.
- Plugins: `plugin.json` at the plugin root (fallback `.codex-plugin/plugin.json`). A plugin
  bundles skills, MCP servers, apps and hooks. Commands and agents are not listed as bundle
  components.
- Marketplace: `codex plugin marketplace add|list|upgrade|remove`. Codex also reads
  `.claude-plugin/marketplace.json`. No documented CLI for plugin install, uninstall or update.
- Subagents: TOML files in `.codex/agents/`. No `tools` or `sandbox` field, they inherit the
  parent's. No documented way to pick a subagent type by name from code.
- Hooks: 14 events. Plugins can bundle them, and users must trust them.
- Headless: `codex exec --json`, `codex exec resume <id>`, `--sandbox`, `--output-schema`.
  No `--allowedTools` or `acceptEdits` equivalent.
- Unverified: whether custom prompts (`/prompts:<name>`) are deprecated.

### Our Claude-specific surface

- Plugin: 34 commands, 31 skills, 6 agents, 55 references, about 55 `bun` scripts, no hooks and
  no MCP config.
- `${CLAUDE_PLUGIN_ROOT}`: 113 hits in 39 files. `/shipwright:*`: 192 hits in 55 files.
  `subagent_type` dispatch in about 8 files.
- `agent`: `agent/runtime/claude.ts` spawns `claude -p`. `agent/runtime/setup.ts` runs
  `claude plugin ...`. MCP registration writes `~/.claude.json`. The Dockerfile installs the
  Claude CLI. Default crons are `/shipwright:*` prompts.
- About 116 test files assert on plugin content or structure.

### Prior art

- Common pattern: one shared `SKILL.md` source with a generated Codex layout.
  Examples: plugin-crosswalk, the compound-engineering Codex target, OpenAI's migrate-to-codex
  skill.

## Phases

| Phase | Pass and spec | Scope | Depends on |
|-------|--------------|-------|-----------|
| P0 | Pass 1, spec 1 | Fix the Claude-side plugin problems listed below. | none |
| P1 | Pass 3, SPEC-0002 | Provider-neutral plugin source (`plugin-src/`) and a target-keyed generator in `agent-lib`. Claude Code is the first target, defined as data like any later one. Dogfood on the agent repo content, then migrate the shipwright plugin; generated output must match today's. | P0 |
| P2 | Pass 4, SPEC-0003 | Commands become skills in both renderings, then the `codex` target: one plugin directory with two manifests, Codex rendering under `codex/`, native wording enforced by a forbidden-string check, agents as skills, real-CLI CI check. | P1 |
| P3 | Pass 5, SPEC-0004 | Codex runtime in `agent`: shared run supervisor with per-runtime adapters, per-agent runtime selector, `codex exec --json` adapter with resume, usage and cost, Codex config (MCP proxy, generated `AGENTS.md`), credentials, pinned CLI in the image, and a HITL real-model smoke that records fixtures. | P1, P2 |
| P4 | Passes 7 and 8, SPEC-0005 | Codex plugin lifecycle in the agent: a PluginManager contract with a shared reconcile, a Codex manager (`plugin add` as install and update with the version from its JSON result, Git-only `marketplace upgrade`, source change as remove and re-add, stale-cache pruning), runtime selection in the sync, a dual-manifest baked marketplace with a Codex `agent-platform`, runtime-aware cron `preCheck`, version stamp, `/health` and admin reporting, a data-driven admin Runtime card, a real-CLI CI job, and (Pass 8, tasks 20.1 to 20.3) runtime-aware agent provisioning, a per-runtime required-env check (API-key-only Claude agents no longer warn) and Codex run error and revoke copy. | P2, P3 |
| P5 | Pass 9, SPEC-0006 | Codex invocation and subagent dispatch: `$plugin:name` form (plugin-gen token and an adapter translation of stored `/plugin:skill` prompts), the Codex runner wired at boot, a corrected waiting rule (`wait_agent`), a static model tiers table, dispatch telemetry, Codex dispatch fragments for `spawn_agent` and `wait_agent`, Codex slugs in the phase config, and a HITL real-model dispatch smoke. TOML custom agents were evaluated and dropped. | P2, P3 |
| P6 | Pass 10, SPEC-0007 | Run one pipeline phase end to end on Codex, publish a parity matrix. | P4, P5 |

Phase research and design happen inside each phase's own pass, not here.

Follow-up items (no phase): co-locate the 15 single-owner scripts with their skills; split very large skills (`plan-session` is 959 lines).

Further targets (for example OpenCode or Cursor CLI) are separate later passes: research the provider, add a target definition and fragments, add manifest entries. P1 builds the foundation so that is all they need.

## P0 triage (Claude Code issues and plugin validity)

Issues were triaged one by one. Items marked "P0 fix" are in the scope of the P0 pass.

| Item | Decision |
|------|----------|
| [#105549](https://github.com/anthropics/claude-code/issues/105549) headless `enabledPlugins` does not load | Not affecting us: agents run `claude plugin install`, not `enabledPlugins`. |
| [#95175](https://github.com/anthropics/claude-code/issues/95175) `autoUpdate` never fires | Not affecting us: setup runs `marketplace update` and `plugin update` explicitly. P4 note: update cadence is explicit-only. |
| [#94516](https://github.com/anthropics/claude-code/issues/94516) failed refresh reports "already latest" | P0 fix: read back the installed version or sha after update, and surface a failed marketplace refresh instead of trusting the exit code. |
| [#116225](https://github.com/anthropics/claude-code/issues/116225) marketplace file not at repo root fails to load | P0 fix: the `agent` marketplace lives at `plugins/.claude-plugin/marketplace.json`. Move it to a repo-root `.claude-plugin/marketplace.json` with source `./plugins/agent-platform`, and update the Dockerfile copy, baked-marketplace discovery and manifest tests. Likely cause of the web plugin loader rejecting the `agent` plugin; confirm against the loader's exact error. |
| [#102149](https://github.com/anthropics/claude-code/issues/102149) duplicate skill listing | Not affecting us: cosmetic, interactive UI only. |

Also in P0 scope from `claude plugin validate`: the plugin-root `CLAUDE.md` is not loaded as
context, `commands/references/escalation-pattern.md` has no frontmatter, and the missing
plugin version is intended (a CI test enforces it). The `agent-platform` plugin also has no
icon or README.

## Open items

- The exact error from the Claude web plugin loader for the `agent` plugin.
- Whether Codex custom prompts are deprecated (decides how commands map in P1 and P2).
