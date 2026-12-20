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

## Pass 3 — 2026-12-20 — specs 2 (roadmap phase P1: portable plugin source and generator)

Spec: [`SPEC-0002.md`](./SPEC-0002.md). Home repo `app-vitals/shipwright`; target repos
`app-vitals/shipwright`, `app-vitals/agent` and `app-vitals/specialists`.

### Design

**Generator (`agent`, `lib/plugin-gen`).** A provider-neutral engine shipped as the subpath
`@app-vitals/agent-lib/plugin-gen`. It renders markdown with four closed tags, `{% plugin_root %}`,
`{% cmd <plugin>:<name> %}`, `{% config_dir %}` and `{% include <name> %}`. Any other `{%` is an error
with file and line. A **target** is a registered definition: its name, token values, a path mapper and
its include-fragment directory (`fragments/<target>/`). Claude Code is `targets/claude.ts`, defined
with the same shape any later target uses; its path mapper happens to be identity. The engine and the
neutral source contain no provider names. There is no frontmatter-transform hook yet: the first target
that needs one adds it.

**Manifest and ownership.** `plugin-src/plugin-gen.json` lists mappings of `{src, out, target}`, one
per migrated tree. The source tree mirrors the Claude output paths. Everything under a mapped `src` is
generated; scripts, tests, plugin manifests and the plugin-root `CLAUDE.md` stay hand-written beside
the output. `check` fails on a differing generated file, a missing output, or an orphan `.md` in a
mapped output directory, and names the source to edit and the command to run.

**Delimiter choice.** `{% tag %}` has zero hits across the 155 plugin and template files scanned.
`{{ }}` collides (45 hits in 7 files, plus 20 as `${{ secrets.* }}`), `<<` collides with heredocs
(19 hits).

**Dogfood first (`agent`).** The `agent-platform` plugin (3 skills) and the `RUNTIME.md` workspace
template move to `plugin-src/` first. `RUNTIME.md` becomes a neutral core plus
`fragments/claude/waiting-and-polling.md`, the largest Claude-specific section. The other
Claude-specific lines in it (`AskUserQuestion` guidance, the Slack MCP tool name) stay as plain text
and are handled with the second target. The `CLAUDE.md` workspace template (`@file` imports) is left
alone for the same reason.

**Migration (`shipwright`).** After the agent-repo release is adopted (a pin bump), the shipwright
plugin markdown migrates one tree at a time (agents, references, skills, commands), each PR running
a codemod that tokenizes the mechanical constructs and proves the generated output unchanged. A CI
step next to the MCP-docs drift check runs `generate:plugin` and `git diff --exit-code -- plugins/shipwright`.

**Byte-level normalization.** `${CLAUDE_PLUGIN_ROOT}` appears braced (108 hits), unbraced
`$CLAUDE_PLUGIN_ROOT` (5 hits) and quoted. The codemod rewrites the unbraced form to the braced form
first. It is shell-identical but not byte-identical, so the few content tests that assert the unbraced
text are updated in the same task, and each PR lists the exact bytes that changed.

#### Test reasoning

- Generator: unit tests for each tag, unknown-tag and missing-fragment errors, `check` failure modes,
  and a throwaway second target with different tokens and layout, which proves the engine is not
  shaped around the first target.
- Dogfood and migration: content tests and the CI drift gate are the equivalence proof. Existing
  `*.content.test.ts` files (about 3,975 assertions in 118 files) run unchanged against the generated
  output.
- Consumer tasks: no new tests; existing pin and smoke tests cover them.

### Breaking Change Scan

All changes are additive or output-preserving. The generator is a new module, and generated output is
byte-identical to today's apart from the recorded normalization. Output paths do not change, so these
consumers are unaffected: the Dockerfiles that copy `plugins/`, `.claude-plugin/marketplace.json`,
`site/docs-source-map.json`, and the content tests that read plugin files by path. The contract paths
`lib` and `runtime` in `app-vitals/agent` are touched, so one consumer task per downstream repo from
the consumers lookup is queued (`specialists` on `chore/agent-base-tag`, `shipwright` on
`chore/platform-release`).

### Tasks

| Task | Repo | Title | Depends on | Layer | Hours | Complexity | Model |
|------|------|-------|-----------|-------|-------|-----------|-------|
| codex-port-5.1 | app-vitals/agent | feat: add plugin-gen module to agent-lib | none | Shared | 7 | 5 | opus |
| codex-port-5.2 | app-vitals/agent | feat: generate agent-platform plugin from plugin-src with CI drift gate | 5.1 | Shared | 4 | 3 | sonnet |
| codex-port-5.3 | app-vitals/agent | refactor: generate RUNTIME.md template from neutral core plus fragment | 5.2 | Shared | 3 | 3 | sonnet |
| codex-port-5.4 | app-vitals/specialists | chore: adopt agent base image release | 5.1, 5.2, 5.3 (`@released`) | Shared | 1 | 1 | haiku |
| codex-port-5.5 | app-vitals/shipwright | chore: adopt agent platform release | 5.1, 5.2, 5.3 (`@released`) | Shared | 2 | 2 | haiku |
| codex-port-6.1 | app-vitals/shipwright | feat: add plugin-src with generator script, CI drift gate and agents tree | 5.5 | Shared | 6 | 4 | sonnet |
| codex-port-6.2 | app-vitals/shipwright | refactor: migrate references tree to plugin-src | 6.1 | Shared | 4 | 3 | sonnet |
| codex-port-6.3 | app-vitals/shipwright | refactor: migrate skills tree to plugin-src | 6.2 | Shared | 4 | 3 | sonnet |
| codex-port-6.4 | app-vitals/shipwright | refactor: migrate commands tree to plugin-src | 6.3 | Shared | 4 | 3 | sonnet |
| codex-port-6.5 | app-vitals/shipwright | docs: document plugin-src workflow for contributors | 6.4 | Shared | 2 | 2 | haiku |
| codex-port-6.6 | app-vitals/shipwright | chore: update marketplace-dev skill for plugin-src (HITL) | 6.4 | Shared | 1 | 1 | haiku |

Priority is medium on every task. No tasks share a branch.

### Dependency Map

```
[START]
  └─ codex-port-5.1: plugin-gen module (no deps)
        └─ codex-port-5.2: generate agent-platform plugin (needs 5.1)
              └─ codex-port-5.3: RUNTIME.md template split (needs 5.2)
                    ├─ codex-port-5.4: specialists base-image adoption (needs 5.1, 5.2, 5.3 @released)
                    └─ codex-port-5.5: shipwright pin bump (needs 5.1, 5.2, 5.3 @released)
                          └─ codex-port-6.1: plugin-src + generator script + CI gate + agents tree
                                └─ codex-port-6.2: references tree
                                      └─ codex-port-6.3: skills tree
                                            └─ codex-port-6.4: commands tree
                                                  ├─ codex-port-6.5: contributor docs
                                                  └─ codex-port-6.6: marketplace-dev skill (HITL)
```

All eleven tasks are safe to deploy standalone: yes.

### Not carried

- A committed inventory of semantic Claude constructs: it would change file and line numbers on every
  edit. The second target's planning pass greps them fresh.
- The `CLAUDE.md` workspace template and the semantic lines in `RUNTIME.md`: left for the second target.

### Decision Log

- Neutral source at `plugin-src/`, generated Claude output committed in place: chosen with the owner;
  keeps every consumer and test path unchanged.
- Generator in `agent-lib` as a subpath, not a new package: the agent packages release in lockstep, so
  a new package would add a publish pipeline without versioning independence.
- Placeholder syntax `{% tag %}`, closed four-tag set: the scan above; owner chose it.
- Mechanical tokens now, semantic constructs per target later: owner delegated; avoids inventing block
  boundaries before the second target exists.
- Provider-neutral engine, Claude defined as data like any later target: owner direction, so further
  providers are incremental passes.
- Agent repo content first, then shipwright: dogfood the generator on small content before the 139-file
  migration.
- `@released` edges on 5.4 and 5.5: tasks in `app-vitals/agent` carry a null `releasedAt` in the store
  but reach `deployed`, and earlier passes' `@released` edges on agent tasks resolved by status, so the
  flag is kept as in Pass 2.
