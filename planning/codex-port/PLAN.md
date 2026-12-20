# Plan: Codex port

Session `codex-port`. Append-only passes: each roadmap phase is planned as one pass of this session. Roadmap: [`ROADMAP.md`](./ROADMAP.md).

## Pass 1 — 2026-12-19 — specs 1 (roadmap phase P0: Claude plugin health)

Home repo `app-vitals/shipwright`; target repos
`app-vitals/shipwright` and `app-vitals/agent`. Spec: [`PRODUCT-SPEC.md`](./PRODUCT-SPEC.md).

### Design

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

#### Test reasoning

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

### Breaking Change Scan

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

### Tasks

| ID | Repo | Title | Deps | Layer | Hours | Model |
|----|------|-------|------|-------|-------|-------|
| codex-port-1.1 | app-vitals/agent | fix: move agent marketplace to repo root | none | Shared | 4 | sonnet |
| codex-port-1.2 | app-vitals/agent | feat: add icon and README to agent-platform plugin | none | Shared | 2 | sonnet |
| codex-port-2.1 | app-vitals/agent | fix: verify plugin version after update in setup | none | Background | 3 | sonnet |
| codex-port-3.1 | app-vitals/shipwright | refactor: move escalation-pattern out of commands | none | Shared | 3 | sonnet |

Tasks 1.1 and 1.2 share the branch `fix/codex-port-p0-agent-marketplace-root` and one PR; the
bundle runs at the higher tier. Priority is medium on every task.

### Dependency Map

```
[START]
  ├─ codex-port-1.1: move agent marketplace to repo root (no deps)
  ├─ codex-port-1.2: icon and README (no deps, bundled with 1.1)
  ├─ codex-port-2.1: version read-back after update (no deps)
  └─ codex-port-3.1: move escalation-pattern (no deps)
```

| Task | Depends on | Blocks | HITL |
|------|------------|--------|------|
| 1.1 | none | none | |
| 1.2 | none | none | |
| 2.1 | none | none | |
| 3.1 | none | none | |

All four tasks are safe to deploy standalone: yes. Roadmap phases P1 and later depend on this pass by
roadmap only; each is planned as a later pass of this session, with milestones continuing from 5.

### Not carried

- "Confirm the web plugin loader accepts the `agent` plugin": the loader is an Anthropic web
  service the pipeline cannot call. It is noted in the PR for a person to check after merge.
- Issues #105549, #95175 and #102149: triaged as not affecting us. See the roadmap.

## Pass 2 — 2026-12-19 — breaking-change gate follow-ups for codex-port-1.1

PR app-vitals/agent#887 (task `codex-port-1.1`) moves the agent marketplace manifest from
`plugins/.claude-plugin/marketplace.json` to a repo-root `.claude-plugin/marketplace.json` and the plugin
source from `./agent-platform` to `./plugins/agent-platform`. The breaking-change gate requires two
downstream tasks that depend on `codex-port-1.1@released`.

### Consumer enumeration (old marketplace layout)

| Consumer | file:line | Affected |
|----------|-----------|----------|
| agent runtime bake | `app-vitals/agent` `runtime/Dockerfile:286,331` | updated in #887 |
| agent tests | `plugins/plugin-manifests.content.test.ts`, `plugins/dockerignore.content.test.ts`, `runtime/base-image-contract.smoke.test.ts:120-135` | updated in #887 |
| specialists image smoke test | `app-vitals/specialists` `image/platform-base.smoke.test.ts:62-65` reads `${base}/agent-platform/.claude-plugin/plugin.json`; the plugin moves to `${base}/plugins/agent-platform/` | **breaks** when the base image picks up the new layout |
| Marketplace-name references (`agent-platform@app-vitals-agent`) in shipwright and agent code, tests and docs | e.g. `agent/lib/default-plugins.ts:11` | not affected: the marketplace name is unchanged |

`vitals-os`, `shipwright` and `intel` hold no layout dependency.

### Tasks

| Task | Repo | Title | Depends on | Layer | Complexity | Model |
|------|------|-------|-----------|-------|-----------|-------|
| codex-port-4.1 | app-vitals/specialists | fix: update platform-base smoke test for repo-root marketplace layout | codex-port-1.1@released | Shared | 1 | haiku |
| codex-port-4.2 | app-vitals/agent | chore: re-check Anthropic web plugin loader for agent-platform plugin | codex-port-1.1@released | Shared | 1 | haiku |
| codex-port-4.3 | app-vitals/shipwright | chore: adopt agent platform release with repo-root marketplace layout | codex-port-1.1@released | Shared | 2 | haiku |

`codex-port-4.2` is ⚠ HITL: it needs a person in the Anthropic web UI. Priority is medium on all three.

The breaking-change gate counts one task per downstream consumer repo returned by the consumers lookup (`app-vitals/specialists` on `chore/agent-base-tag`, `app-vitals/shipwright` on `chore/platform-release`), whether or not that repo reads the old layout. `codex-port-4.1` and `4.3` cover those two and use the lookup's bump branches. `4.2` lives in the upstream repo and does not count toward the gate.

### Dependency Map

```
[codex-port-1.1 @released]
  ├─ codex-port-4.1: specialists smoke test path
  ├─ codex-port-4.3: shipwright platform release bump
  └─ codex-port-4.2: web loader re-check (HITL)
```

All three are safe to deploy standalone: yes.

### Decision Log

- Gate flag: `@released` on all three edges, as the gate requires. Dan confirmed it is satisfied by task status; the null `releasedAt` on released tasks is a likely store bug, not a gate problem.
- The loader re-check, which Pass 1 listed under "Not carried", is now task 4.2 because the gate asks for it.
- Added `codex-port-4.3` after the first gate rerun reported 1 downstream task missing: the gate requires a task in every consumer repo, not only those that read the old layout. `codex-port-4.1` moved to the lookup's bump branch `chore/agent-base-tag`.
