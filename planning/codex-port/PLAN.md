# Plan: Claude plugin health (roadmap phase P0)

Session `codex-port-p0-claude-health`. Home repo `app-vitals/shipwright`; target repos
`app-vitals/shipwright` and `app-vitals/agent`. Roadmap: [`../codex-port/ROADMAP.md`](../codex-port/ROADMAP.md).
Spec: [`PRODUCT-SPEC.md`](./PRODUCT-SPEC.md).

## Design

**Business logic / runtime (`agent`).** `runtime/setup.ts` runs `claude plugin install` then
`claude plugin update` for each spec (around lines 870-900). After each update, read back the
installed version from `~/.claude/plugins/installed_plugins.json` (the file setup already reads
for stale-path detection) and compare it with the version in the marketplace's plugin
manifest. Log a warning when the update command failed, when the refresh did not run, or when
the installed version is behind the marketplace manifest. The warning is non-fatal, matching
the surrounding setup code. This addresses anthropics/claude-code#94516 without depending on
the CLI exit code.

**Packaging (`agent`).** Move `plugins/.claude-plugin/marketplace.json` to a repo-root
`.claude-plugin/marketplace.json`, with the plugin source changed from `./agent-platform` to
`./plugins/agent-platform`. The plugin directory itself does not move, so
`scripts/stamp-plugin-version.ts` and the skill tests keep their paths. The Dockerfile bake
changes so `/opt/shipwright/marketplaces/app-vitals-agent/` has the same layout as the repo
root: `.claude-plugin/` and `plugins/` copied side by side. Baked-marketplace discovery only
needs `.claude-plugin/marketplace.json` in that directory, so `runtime/setup.ts` should not
change for this.

**Plugin metadata (`agent`).** Add a square PNG icon (512 px or larger, under 2 MB) at
`plugins/agent-platform/.claude-plugin/icon.png` and a short `plugins/agent-platform/README.md`.
The icon is a placeholder generated in the repo; real brand art can replace it later. This
ships in the same PR as the marketplace move.

**Plugin structure (`shipwright`).** Move `plugins/shipwright/commands/references/escalation-pattern.md`
to `plugins/shipwright/references/escalation-pattern.md` and update every citation. After the
move `commands/references/` is empty and removed, and Claude Code no longer registers
`shipwright:references:escalation-pattern` as a command.

### Test reasoning

- `agent` marketplace move: content tests. Update `plugins/plugin-manifests.content.test.ts`
  (manifest location, source path, Dockerfile COPY lines), `plugins/dockerignore.content.test.ts`
  (the root `.claude-plugin/` must not be excluded) and `runtime/base-image-contract.smoke.test.ts`
  (baked marketplace path). Add a content test that the repo-root marketplace exists and
  `claude plugin validate`-relevant fields are present.
- Update read-back: unit tests in `runtime/setup.unit.test.ts` against a stubbed exec and a
  fixture `installed_plugins.json`. No real CLI.
- Escalation-pattern move: content tests. Update `references/methodology-contracts/patch.content.test.ts`
  and any other test asserting the old path, and add a test that `commands/` contains no
  `references/` directory.

## Breaking Change Scan

- Moving the `agent` marketplace changes the baked path layout. Consumers listed with
  `file:line` by the implementing task: `runtime/Dockerfile` lines 287 and 331,
  `plugins/plugin-manifests.content.test.ts:62`, `plugins/dockerignore.content.test.ts`,
  `runtime/base-image-contract.smoke.test.ts`, `docs/extending-the-agent-image.md`. The marketplace
  file and the baked layout change in one PR and one image, so no intermediate state exists
  where the file and the Dockerfile disagree. Agents with an already-registered
  `app-vitals-agent` marketplace keep the same registered directory; its manifest and plugin
  location change together in the new image.
- Moving `escalation-pattern.md` renames a file ten or more places cite. The task updates all
  citations atomically in one PR.

## Tasks

| ID | Repo | Title | Deps | Layer | Hours | Model |
|----|------|-------|------|-------|-------|-------|
| codex-port-p0-claude-health-1.1 | app-vitals/agent | fix: move agent marketplace to repo root | none | Shared | 4 | sonnet |
| codex-port-p0-claude-health-1.2 | app-vitals/agent | feat: add icon and README to agent-platform plugin | none | Shared | 2 | sonnet |
| codex-port-p0-claude-health-2.1 | app-vitals/agent | fix: verify plugin version after update in setup | none | Background | 3 | sonnet |
| codex-port-p0-claude-health-3.1 | app-vitals/shipwright | refactor: move escalation-pattern out of commands | none | Shared | 3 | sonnet |

Tasks 1.1 and 1.2 share the branch `fix/codex-port-p0-agent-marketplace-root` and one PR; the
bundle runs at the higher tier. Priority is medium on every task.

## Dependency Map

```
[START]
  ├─ codex-port-p0-claude-health-1.1: move agent marketplace to repo root (no deps)
  ├─ codex-port-p0-claude-health-1.2: icon and README (no deps, bundled with 1.1)
  ├─ codex-port-p0-claude-health-2.1: version read-back after update (no deps)
  └─ codex-port-p0-claude-health-3.1: move escalation-pattern (no deps)
```

| Task | Depends on | Blocks | HITL |
|------|------------|--------|------|
| 1.1 | none | none | |
| 1.2 | none | none | |
| 2.1 | none | none | |
| 3.1 | none | none | |

All four tasks are safe to deploy standalone: yes. The roadmap phases P1 and later depend on
this session by roadmap only; they are separate plan sessions, not queued tasks.

## Not carried

- "Confirm the web plugin loader accepts the `agent` plugin": the loader is an Anthropic web
  service the pipeline cannot call. It is noted in the PR for a person to check after merge.
- Issues #105549, #95175 and #102149: triaged as not affecting us. See the roadmap.
