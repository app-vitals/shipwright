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

## Pass 4 — 2026-12-20 — specs 3 (roadmap phase P2: Codex target and native Codex package)

Spec: [`SPEC-0003.md`](./SPEC-0003.md). Home repo `app-vitals/shipwright`; target repos
`app-vitals/shipwright`, `app-vitals/agent` and `app-vitals/specialists`.

### Design

**Layout.** One plugin directory, two manifests. `plugins/shipwright/` keeps the Claude rendering
(`skills/`, `references/`, `.claude-plugin/`) and gains a Codex rendering under `codex/`
(`codex/skills/`, `codex/references/`) with `.codex-plugin/plugin.json` whose `skills` field points at
`./codex/skills`. `scripts/` and `assets/` are shared. A root `.agents/plugins/marketplace.json` points at
`./plugins/shipwright`. Both renderings are generated from `plugin-src/` and committed under the existing
drift gate. Tested on Codex CLI 0.179.0: the manifest `skills` field redirects the loaded skills directory,
symlinks are dropped on install, and a `commands/` directory triggers automatic `source-command-*`
skills even when a Codex manifest exists.

**Commands become skills first (milestone 7).** Claude has merged commands into skills and a plugin skill is
still invoked as `/shipwright:<name>`, so slash names (and the cron prompts that use them) do not change. The
17 commands that already have a same-named skill are thin wrappers (for example `error-scan` is 19 lines
pointing at a 194-line skill); their flag documentation merges into the skill. The other 16 commands move to
`plugin-src/shipwright/skills/<name>/SKILL.md`. No invocation flags change (no `disable-model-invocation`
changes), so Claude behavior is preserved. After this, `commands/` does not exist, which also removes the
Codex auto-migration duplicates.

**Engine and target (milestone 8, `agent-lib`).** First the generic engine features, proven with the
throwaway target: a per-target frontmatter transform hook and a forbidden-string check. Then the `codex`
target definition: tokens `plugin_root` (a path relative to the file being rendered, depth-aware, plus a
one-line per-target preamble include), `cmd` (the skill name as Codex lists it, `shipwright:<name>`),
`config_dir`, and new target-keyed tags `context_file` (`CLAUDE.md` or `AGENTS.md`), `product` ("Claude Code"
or "Codex") and `args` (`$ARGUMENTS` or "the arguments the user gave"); path mapper
(`skills/<name>/SKILL.md` to `codex/skills/<name>/SKILL.md`, references to `codex/references/`, agents to
skills); frontmatter rules that drop `argument-hint`, `arguments`, `allowed-tools`, `model`, `tools` and
`color` and check that `name` matches the directory (at most 64 characters) and `description` is at most 1024
characters. Generation also warns on a `SKILL.md` over 500 lines.

**Codex package content (milestone 9, `shipwright`).** 9.1 tokenizes the remaining mechanical wording
(`CLAUDE.md` 129 hits in 30 files, product name, `$ARGUMENTS` 40 hits) with a Claude-parity codemod. 9.2
extracts the semantic constructs (dispatch via `subagent_type`/Agent tool/`run_in_background`,
`AskUserQuestion`, `Monitor`, `allowed-tools`) into `{% include %}` fragments whose Claude fragment is the
current text byte for byte. 9.3 adds the Codex mapping, manifests, per-skill `agents/openai.yaml` (implicit
invocation off for the explicit-target executors), the marketplace file, a pinned `@openai/codex` CI check
(`plugin add`, then `debug prompt-input` to assert the skill list) and a forbidden-string ratchet baseline.
9.4 and 9.5 author the native Codex fragments (subagents described the Codex way: spawn a subagent that
follows the named skill; agents become skills) and drive the baseline to zero, at which point the check is
hard.

**Not in this pass.** Runtime driver and dispatch (P3, P5), agent-side install lifecycle (P4), TOML custom
agents, co-locating the 15 single-owner scripts, and splitting large skills.

#### Test reasoning

- Engine features and the Codex target: unit tests, including the throwaway second target, forbidden-string
  failures, frontmatter limits and depth-aware plugin-root rendering.
- Skill migration and tokenization: the existing content tests (26 under `commands/`, about 15 elsewhere)
  are retargeted to the new paths and keep every assertion; the drift gate proves the Claude output.
- Codex package: a CI job installs it with the pinned CLI and asserts the skill list and that no
  `source-command-*` entry exists; a content test asserts every Codex skill has a valid name and description.
  Behavior under a real model is covered by the P6 dogfood pass.

### Breaking Change Scan

Converting commands to skills moves files that consumers read by path. Consumers enumerated:

| Consumer | Location | Effect |
|----------|----------|--------|
| Content, unit and integration tests beside the commands | 26 files in `plugins/shipwright/commands/` | move with their command and retarget the path |
| Tests elsewhere that read `commands/` paths | `references/methodology-contracts/*.content.test.ts`, `references/breaking-changes.content.test.ts`, `test/*.content.test.ts`, `pr-label-guard.content.test.ts`, `scripts/*.unit.test.ts`, `skills/*/SKILL.content.test.ts`, `task-store/src/reason-code-unblock.content.test.ts`, `agent/src/coding/review-file-retention-sweep.content.test.ts` | retarget in the owning task |
| Site docs source map | `site/docs-source-map.json`, 18 entries | update to skill paths in 7.4 |
| Doc comments naming `commands/*.md` | `agent/src/coding/check-helpers.ts`, `loop-orchestrator.ts`, `check-plan.ts`, `task-store/src/reason-code.ts`, `pull-request-service.ts`, three plugin scripts | update in 7.4 |
| Slash invocations (`/shipwright:dev-task` and others, about 100 in code) | cron prompts and orchestrators | unchanged; a plugin skill keeps the same slash name |

The conversion lands in four sequential PRs, each moving its files and its tests together, so no
intermediate state has a test pointing at a missing path. Safe to deploy standalone: yes, each task.

### Tasks

| Task | Repo | Title | Depends on | Hours | Complexity | Model |
|------|------|-------|-----------|-------|-----------|-------|
| codex-port-7.1 | app-vitals/shipwright | refactor: merge the 17 thin command wrappers into their skills | none | 4 | 3 | sonnet |
| codex-port-7.2 | app-vitals/shipwright | refactor: convert 7 small commands to skills | 7.1 | 3 | 3 | sonnet |
| codex-port-7.3 | app-vitals/shipwright | refactor: convert dev-task, patch, review and merge to skills | 7.2 | 4 | 3 | sonnet |
| codex-port-7.4 | app-vitals/shipwright | refactor: convert the remaining commands to skills and remove commands/ | 7.3 | 5 | 4 | sonnet |
| codex-port-8.1 | app-vitals/agent | feat: add frontmatter transform and forbidden-string check to plugin-gen | none | 6 | 5 | opus |
| codex-port-8.2 | app-vitals/agent | feat: add the codex target to plugin-gen | 8.1 | 5 | 4 | sonnet |
| codex-port-8.3 | app-vitals/specialists | chore: adopt agent base image release | 8.1, 8.2 (`@released`) | 1 | 1 | haiku |
| codex-port-8.4 | app-vitals/shipwright | chore: adopt agent platform release | 8.1, 8.2 (`@released`) | 2 | 2 | haiku |
| codex-port-9.1 | app-vitals/shipwright | refactor: tokenize CLAUDE.md, product-name and $ARGUMENTS wording | 7.4, 8.4 | 5 | 3 | sonnet |
| codex-port-9.2 | app-vitals/shipwright | refactor: extract dispatch and tool-specific constructs into includes | 9.1 | 6 | 4 | sonnet |
| codex-port-9.3 | app-vitals/shipwright | feat: add Codex manifest, marketplace and package with real-CLI CI check | 9.2 | 7 | 4 | sonnet |
| codex-port-9.4 | app-vitals/shipwright | feat: author native Codex dispatch and agent-as-skill content | 9.3 | 8 | 5 | opus |
| codex-port-9.5 | app-vitals/shipwright | feat: author remaining native Codex content and enforce the forbidden-string check | 9.4 | 6 | 4 | sonnet |
| codex-port-9.6 | app-vitals/shipwright | docs: add Codex install and contributor docs | 9.5 | 3 | 2 | haiku |
| codex-port-9.7 | app-vitals/shipwright | chore: update marketplace-dev skill for the Codex package (HITL) | 9.5 | 1 | 1 | haiku |

Priority is medium on every task. No tasks share a branch.

### Dependency Map

```
[START]
  ├─ codex-port-7.1 → 7.2 → 7.3 → 7.4                       (shipwright, commands to skills)
  └─ codex-port-8.1 → 8.2                                     (agent-lib, Codex target)
        ├─ codex-port-8.3  (specialists, needs 8.1, 8.2 @released)
        └─ codex-port-8.4  (shipwright pin bump, needs 8.1, 8.2 @released)
  7.4 + 8.4 → codex-port-9.1 → 9.2 → 9.3 → 9.4 → 9.5
                                                  ├─ codex-port-9.6  (docs)
                                                  └─ codex-port-9.7  (marketplace-dev skill, HITL)
```

All fifteen tasks are safe to deploy standalone: yes.

### Not carried

- Codex runtime driver, session resume, cron dispatch and the agent-side install lifecycle: P3, P4, P5.
- TOML custom agents: a conditional later item (removed from the roadmap if we opt out).
- Co-locating the 15 single-owner scripts with their skills: a low-priority follow-up item, not a phase.
- Any `disable-model-invocation` change: deferred so this pass preserves Claude behavior.

### Decision Log

- One plugin directory with two manifests, Codex rendering under `codex/` (owner chose option 3 after the
  prior-art search and the redirect test on Codex 0.179.0). Committed output with a drift gate, as for Claude.
- Commands to skills first, in both renderings: owner's direction; Claude's docs say commands are merged into
  skills.
- Native, enforced: new target-keyed tags plus a forbidden-string check that starts as a ratchet.
- Agents become skills in the Codex rendering; TOML custom agents are a conditional later item.
- Plugin root: Claude keeps `${CLAUDE_PLUGIN_ROOT}`; Codex renders a path relative to the skill file with a
  one-line preamble. Of 47 non-test scripts, 15 have one owner, 18 are shared, 14 are code or CI only, so the
  tag stays and a low-priority follow-up item covers the 15.
- `@released` edges on 8.3 and 8.4 as in Pass 3: tasks in `app-vitals/agent` reach `deployed` and the store now
  satisfies those edges by status (#6615).
- Codex has `plugin add/list/remove` and `marketplace add/list/upgrade/remove` (0.179.0); the roadmap's P4
  scope is updated accordingly.

## Pass 5 — 2026-12-21 — specs 4 (roadmap phase P3: Codex runtime in the agent)

Spec: [`SPEC-0004.md`](./SPEC-0004.md). Home repo `app-vitals/shipwright`; target repos
`app-vitals/shipwright` and `app-vitals/agent` (all code tasks are in `app-vitals/agent`).

### Design

**Runtime contract and shared supervisor (milestone 10).** `runtime/claude.ts` (1,077 lines) splits into a
shared supervisor and per-runtime adapters under `runtime/agent-run/`. Shared: the per-session queue, spawn,
cgroup and `killTree`, idle and ceiling timers, abort, retry gating driven by an adapter `isTransient`
predicate, session persistence, env build and Sentry reporting. Per runtime (a `RuntimeAdapter`): binary and
argv builder, the NDJSON event interpreter (session id, usage, terminal result, progress phases, telemetry),
resume semantics, error classification and cost normalization. Neutral names (`RunError`, `RunTimeoutError`,
`RunAbortedError`, a neutral result type) are introduced and the Claude names stay as aliases. The published
subpath `@app-vitals/agent-runtime/claude` and `createRunClaude` keep working. Slack, chat-poller,
cron-handler, cron-failure-reporter and the extension seam move to the neutral types additively.

**Selection (milestone 11).** `SHIPWRIGHT_AGENT_RUNTIME` (`claude` or `codex`, default `claude`) is an
`AgentEnv` row like `ANTHROPIC_MODEL`. `boot.ts` builds one dispatching runner at the two construction sites
and picks the adapter from the live config on each call, so a change applies on the next config sync with no
restart. Admin gets the runtime field, `CODEX_MODEL` and `CODEX_API_KEY` rows, and a warning when an agent with
custom `AgentTool` rows selects Codex (the rows are not enforced there).

**Codex adapter (milestone 12).** `codex exec --json --skip-git-repo-check`, prompt on stdin, the container as
the boundary (`--sandbox danger-full-access`, no approvals), `-m` for the model, `exec resume <thread_id>` to
resume, stdin closed. Events: `thread.started` gives the session id; `item.completed` carries the final
`agent_message` and error items (a `warning` severity is not fatal); `turn.completed` carries usage, which is
cumulative on a resumed thread, so each run's usage is the delta from the previous total. Cost comes from a
pricing table (GPT rates added, unknown models cost 0). Progress phases and run telemetry map Codex item
types (`command_execution`, `file_change`, `mcp_tool_call`, `web_search`, `reasoning`) instead of Claude tool
names. A contract suite runs the shared behaviors (resume retry, idle and ceiling timeouts, abort, session
persistence, error mapping) against both adapters. A smoke script records real fixtures when a key is present.

**Codex environment (milestone 13).** `CODEX_API_KEY` joins the child-env allowlist with a federation-guard
analogue. `CODEX_HOME` lives under the persisted agent home like `~/.claude`. The generated `config.toml`
registers the loopback MCP proxy (`[mcp_servers.proxy]`) and sets `project_doc_max_bytes = 65536`. At the start
of each Codex run `AGENTS.md` is assembled in the workspace root from `RUNTIME`, `SOUL`, `IDENTITY`,
`BOOTSTRAP`, `SPECIALTY` and `VOICE` in the same order as `CLAUDE.md`, with a header saying it is generated and
a log warning at about 80% of the cap. A global `$CODEX_HOME/AGENTS.md` is seeded empty once and is
agent-owned. `context-stamp.ts` hashes the runtime's own file list. The workspace template renders through the
existing `codex` target with a native Codex `waiting-and-polling` fragment (no `run_in_background` pitfall:
Codex waits for requested subagents). The image installs a pinned `@openai/codex` with a version assertion and a
Renovate regex, and the Claude version probe becomes a runtime version probe for `/health` and the context
stamp.

**Close-out (milestone 14).** Docs for the Codex runtime, and a HITL task where a person provisions a Codex
API key and runs the smoke script to commit real JSONL fixtures.

#### Test reasoning

- Contract and extraction: `runtime/claude.unit.test.ts` (3,106 lines) and every consumer test pass unchanged
  against the extracted supervisor, which is the equivalence proof. The repo forbids `mock.module`; the existing
  injected `spawner` fakes are reused for the shared supervisor and the Codex adapter.
- Codex adapter: unit tests against hand-built fixtures under `runtime/fixtures/codex-json/` (clean turn, resume,
  warning item, error item, truncated stream, cumulative usage), then re-asserted against the real fixtures from
  the smoke task.
- Environment: unit tests for config and `AGENTS.md` assembly (order, header, size warning, local global-file
  seeding), integration tests for child-env filtering, and the base-image contract smoke test extended with
  `codex --version`.

### Breaking Change Scan

The runner types are exported and consumed outside the repo, so every rename is an alias and nothing is removed:

| Consumer | Location | Effect |
|----------|----------|--------|
| `createRunClaude` and the `./claude` subpath export | `agent/runtime/package.json`, `claude.ts` | kept, now a thin wrapper over the supervisor |
| `ClaudeRunResult`, `ClaudeRunError`, `ClaudeTimeoutError`, `ClaudeAbortedError`, `reportClaudeError`, `FLOOR_TOOLS`, `liveClaudeConfig`, `setLiveClaudeConfig`, `EarlySessionIdCallback`, `ProgressCallback` | `claude.ts` | kept as aliases of the neutral names; the two callback types are the likeliest to move since progress phases change to Codex item types; 10.1 defines the neutral callback types and 10.2 owns the `claude.ts` alias exports (`EarlySessionIdCallback`, `ProgressCallback`), because shipwright `extension.ts` and `loop-orchestrator.ts` fail to compile if either alias is missed |
| `AgentExtensionContext.runner` | `agent-extension.ts:55` | type widened additively |
| shipwright loop orchestrator and `hitl` script | `shipwright/agent/src/coding/loop-orchestrator.ts` lines 76-81, 274, 300, 1357, 1371, 1382, `shipwright/agent/src/coding/extension.ts` lines 17-20 (imports `EarlySessionIdCallback` and `ProgressCallback`) and `shipwright/scripts/hitl.ts` line 43 (`FLOOR_TOOLS`) | unchanged, still importing the Claude names |
| `slack.ts`, `chat-poller.ts`, `cron-handler.ts`, `cron-failure-reporter.ts`, `chat-token-reporter.ts` | `agent/runtime` | moved to neutral types in 10.3, behavior unchanged |

`specialists` and `vitals-os` do not use these names. Safe to deploy standalone: yes, each task. No consumer
migration is needed, so no consumer task is queued. The root `CLAUDE.md` makes platform bumps conductor-owned and
forbids pure-bump consumer tasks, so the paired `specialists` and `shipwright` bump tasks that earlier passes
queued are not created here.

### Tasks

| Task | Repo | Title | Depends on | Hours | Complexity | Model |
|------|------|-------|-----------|-------|-----------|-------|
| codex-port-10.1 | app-vitals/agent | refactor: define the runtime adapter contract and neutral run types | none | 5 | 4 | opus |
| codex-port-10.2 | app-vitals/agent | refactor: extract the shared run supervisor and port Claude to an adapter | 10.1 | 8 | 5 | opus |
| codex-port-10.3 | app-vitals/agent | refactor: use neutral run types in Slack, chat, cron and extension seams | 10.2 | 6 | 4 | sonnet |
| codex-port-11.1 | app-vitals/agent | feat: add the runtime selector and per-call dispatching runner | 10.3 | 6 | 4 | sonnet |
| codex-port-11.2 | app-vitals/agent | feat: add runtime, Codex model and credential fields to admin with a tool-rule warning | 11.1 | 5 | 3 | sonnet |
| codex-port-12.1 | app-vitals/agent | feat: add the Codex adapter: argv, resume and session handling | 11.1 | 6 | 4 | sonnet |
| codex-port-12.2 | app-vitals/agent | feat: parse Codex JSON events into usage, progress and errors | 12.1 | 7 | 4 | sonnet |
| codex-port-12.3 | app-vitals/agent | test: add an adapter contract suite run against both runtimes | 12.2 | 5 | 3 | sonnet |
| codex-port-12.4 | app-vitals/agent | test: add an authenticated Codex smoke script that records fixtures | 12.2 | 4 | 3 | sonnet |
| codex-port-13.1 | app-vitals/agent | feat: add Codex credentials, child env and a persisted CODEX_HOME | 11.1 | 5 | 3 | sonnet |
| codex-port-13.2 | app-vitals/agent | feat: write the Codex config.toml with the MCP proxy | 13.1 | 5 | 3 | sonnet |
| codex-port-13.3 | app-vitals/agent | feat: assemble Codex AGENTS.md per run with a native waiting section | 8.2, 11.1 | 6 | 4 | sonnet |
| codex-port-13.4 | app-vitals/agent | build: install and pin the Codex CLI in the image with a version probe | 11.1 | 4 | 3 | sonnet |
| codex-port-14.1 | app-vitals/agent | docs: add the Codex runtime docs | 12.3, 13.3, 13.4 | 3 | 2 | haiku |
| codex-port-14.2 | app-vitals/agent | chore: run the authenticated Codex smoke and commit real fixtures (HITL) | 12.4, 13.2, 13.4 | 2 | 2 | haiku |

Priority is medium on every task. No tasks share a branch.

### Dependency Map

```
[START]
  └─ codex-port-10.1 → 10.2 → 10.3 → 11.1
                                      ├─ 11.2                       (admin fields and warning)
                                      ├─ 12.1 → 12.2 → 12.3, 12.4  (Codex adapter, contract suite, smoke script)
                                      ├─ 13.1 → 13.2                (credentials, config.toml)
                                      ├─ 13.3  (needs 8.2 too)      (AGENTS.md assembly)
                                      └─ 13.4                       (image install and version probe)
  12.3 + 13.3 + 13.4 → 14.1                                         (docs)
  12.4 + 13.2 + 13.4 → 14.2                                         (HITL: real-key smoke, real fixtures)
```

All fifteen tasks are safe to deploy standalone: yes.

### Not carried

- Plugin install lifecycle on Codex (P4) and cron prompt and `subagent_type` dispatch (P5).
- Enforcing `AgentTool` rows on Codex, per-cron runtime overrides, and TOML custom agents.
- Paired `specialists` and `shipwright` consumer bump tasks: conductor-owned per the root `CLAUDE.md`.

### Decision Log

- Shared supervisor plus per-runtime adapters, Claude first with its tests unchanged (owner chose it over a
  copy-and-adapt `codex.ts`).
- Container is the security boundary: `--sandbox danger-full-access`, no approvals. Codex's Linux sandbox failed
  here (`bwrap: No permissions to create a new namespace`) and OpenAI's guidance recommends this setup for an
  isolated container. Tool rows are not enforced on Codex; admin warns.
- Runtime selection is a per-agent `SHIPWRIGHT_AGENT_RUNTIME` env row with per-call dispatch, no migration.
- `AGENTS.md` generated each run from the same parts as `CLAUDE.md` with a 65536-byte cap and an 80% warning;
  the agent-owned persistent file is the native global `$CODEX_HOME/AGENTS.md` (an `AGENTS.local.md` was tested
  and is not read by Codex).
- A HITL smoke task provisions a Codex API key and records real fixtures; nothing else waits on it.
- No cost from Codex: pricing table plus usage deltas from cumulative totals, unknown models cost 0.
- No consumer bump tasks: the root `CLAUDE.md` makes platform bumps conductor-owned and forbids pure-bump
  consumer tasks, and the Claude names stay as aliases so no consumer needs a code change. If the
  breaking-change gate still asks for a consumer task, add it on that repo's bump branch then.

## Pass 6 — 2026-12-21 — specs 4 (breaking-change gate pairing for 13.1 and 13.4)

Two tasks in `app-vitals/agent` (13.1 PR #910, 13.4 PR #911) are blocked by the breaking-change gate: 13.1
changes `lib/` (a contract path), 13.4 changes `runtime/Dockerfile` (contract path `runtime`). Pass 5 said to
add consumer tasks on the bump branches if the gate asked; it did.

### Design

The consumer lookup (`/api/consumers?upstream=app-vitals/agent`) returns two repos, each with its bump branch.
One consumer task per repo serves both blocked PRs, so each depends on both `codex-port-13.1@released` and
`codex-port-13.4@released`. 13.1 is accepted as a contract change (owner decision): the `CODEX_API_KEY` addition
to `SECRET_ENV_VARS` ships with a `feat!` marker rather than moving out of the exported tuple.

| Task | Repo / branch | Depends on |
|---|---|---|
| codex-port-13.5 | `app-vitals/specialists` / `chore/agent-base-tag` | 13.1@released, 13.4@released |
| codex-port-13.6 | `app-vitals/shipwright` / `chore/platform-release` | 13.1@released, 13.4@released |

### Decision Log

- `@released` edges: verified against the upstream repo, per root CLAUDE.md. Recent `app-vitals/agent` tasks
  (`codex-port-8.1`, `8.2`) are `deployed` with non-null `releasedAt` in the
  store, and the store also resolves these edges by status (#6615), so the flagged edge is kept.
- Both consumer tasks follow the 8.3/8.4 shape; they are gate-driven, not general pure-bump tasks.
- 13.1 stays a contract change (`feat!`), per the owner.

## Pass 7 — 2026-12-22 — specs 5 (roadmap phase P4: Codex plugin lifecycle in the agent)

Spec: [`SPEC-0005.md`](./SPEC-0005.md). Home repo `app-vitals/shipwright`; target repos
`app-vitals/shipwright`, `app-vitals/agent` and `app-vitals/specialists`. Pass 6 was the breaking-change gate
pairing for spec 4, so the roadmap's pass numbers shift by one from here (P4 is Pass 7).

### Design

**PluginManager contract and shared reconcile (milestone 15).** `runtime/setup.ts` `installPlugins` (a 220-line
function) splits into a shared reconcile and per-runtime managers under `runtime/plugins/`:
`types.ts` (a `PluginManager`: runtime kind, state directory, marketplace manifest path, add, remove and update a
marketplace, read the registry, install, uninstall and update a plugin, read installed state, read the
marketplace's plugin version, and the child env), `reconcile.ts` (the ledger, ordering of uninstall, remove, add,
install and update, baked-wins precedence, source normalization, GitHub failure hints, the non-fatal wrapper) and
`claude.ts` (today's behavior moved unchanged). `installPlugins` stays exported from `setup.ts` with its positional
signature and gains an optional trailing manager argument that defaults to the runtime's manager, so the
shipwright callers (`scripts/hitl.ts`, `scripts/agent-workspace-pull.ts`) are untouched. The ledger file is keyed
per runtime (the Claude one keeps its current name).

**Codex plugin manager (milestone 16).** `runtime/plugins/codex.ts` wraps `codex plugin` with `--json`:
`marketplace add <source> [--ref]` (Git sources only take a ref; a local path is local), `marketplace remove`,
`marketplace upgrade` only for Git marketplaces (never for baked local directories, which update when the image
rolls out), `plugin add` as both install and update with the version taken from its JSON result and compared with
the marketplace's plugin manifest to warn when the installed version is behind (mirroring the Claude read-back),
`plugin list --json` for installed state, and `plugin remove`. A changed source or ref is remove then add (Codex
refuses a marketplace name from a different source). After an add, version directories other than the installed
path under `cache/<marketplace>/<plugin>/` are pruned. The Codex child env keeps `CODEX_HOME` (the current
`pluginEnv` strips it) and `CODEX_API_KEY`. The boot, entrypoint and plugin sync gate choose the manager through the
runtime resolver, and the gate key includes the runtime so a runtime change re-runs the sync. A CI job runs the
manager against a pinned real `@openai/codex` in an isolated `CODEX_HOME` (local marketplace, add twice, version
bump re-add, remove, a Git marketplace, and the failure exits).

**Dual-manifest baked marketplace (milestone 17).** `plugin-src/plugin-gen.json` gets a `codex` mapping for
`agent-platform`; the plugin gains a hand-maintained `.codex-plugin/plugin.json` and the repo root a
`.agents/plugins/marketplace.json` beside `.claude-plugin/marketplace.json`. The skills' Claude-specific wording
and the transcript location use the existing target tags and fragments (`{% product %}`, a per-target transcript
path), with the forbidden-string check applied to the Codex rendering; the MCP tool name stays (Codex exposes
`mcp__proxy__slack__post_message` too). `runtime/Dockerfile` bakes both manifests into the same
`/opt/shipwright/marketplaces/app-vitals-agent/` directory. `discoverBakedMarketplaces` and the baked reporter look
for the active runtime's manifest. The base-image contract smoke test, `plugin-manifests.content.test.ts` and
`dockerignore.content.test.ts` change together (the repo rule for Dockerfile edits).

**Dependents and reporting (milestone 18).** The cron `preCheck` `plugin:script` lookup resolves through the active
manager (Claude's installed-plugins file, Codex's `list --json` or install path). The plugin version stamp stops
pointing at a manifest path that does not exist in this repo and reads the active runtime's. `/health` gains
additive fields (plugin runtime, installed plugin versions, last sync status) and admin shows the baked
marketplaces for the active runtime, with a runtime caveat on the Plugins card and runtime-neutral wording.
The admin Runtime card is driven by a per-runtime field table in `agent-runtime-fields.ts`: Claude shows model
(`ANTHROPIC_MODEL`), fallback model, effort and credentials (hidden under federation), Codex shows model and API
key; the selected runtime's group is shown, and the tool-rule warning and the OpenAPI field list read the same
table.

**Close-out (milestone 19).** Docs for the Codex plugin lifecycle, and the two gate-pairing bump tasks.

#### Test reasoning

- Extraction: `setup.unit.test.ts`, `setup.integration.test.ts`, `plugin-sync-gate.unit.test.ts`,
  `baked-marketplaces-reporter.unit.test.ts` and the base-image contract smoke test pass unchanged; they are the
  Claude equivalence proof. Exec stays faked with the existing recording `ExecFn` (no `mock.module`).
- Codex manager: recording-exec unit tests mirroring the Claude cases (ledger reconcile, stale path, failed
  uninstall, version read-back match, mismatch, missing entry, update-failure warning), plus the real-CLI CI job.
- Rendering and baking: content tests for the Codex rendering and both manifests, the existing Dockerfile and
  manifest tests updated together.
- Admin: smoke tests for the data-driven card (Claude and Codex), unit tests for the field table.

### Breaking Change Scan

The plugin-flow exports are consumed outside the repo, so the refactor is additive:

| Consumer | Location | Effect |
|----------|----------|--------|
| `installPlugins` via `@app-vitals/agent-runtime/setup` | `shipwright/scripts/hitl.ts` lines 44, 652; `shipwright/scripts/agent-workspace-pull.ts` lines 18, 52-53, 206, 273, 340 | signature kept; the manager is an optional trailing argument |
| `entrypoint.ts` and `boot.ts` plugin sync calls | `agent/runtime` (`entrypoint.ts:159`, `boot.ts:529`, `boot.ts:638-660`) | updated in 16.2 with the runtime resolver |
| `discoverBakedMarketplaces`, the baked reporter and the sync gate | `agent/runtime` | become manifest-path aware; defaults keep the Claude behavior |
| Claude plugin state readers | `cron-handler.ts:191-316`, `boot.ts:344-355`, `context-stamp.ts:200-239` | resolved through the manager in 18.1 |
| Admin plugin rows and the config bundle | `admin/src/agent-plugins.ts`, `api.ts:465-486` | unchanged shape; the same rows are installed by whichever runtime is active |

`specialists` and `vitals-os` do not use these exports. Safe to deploy standalone: yes, each task. Every code task
touches the agent contract paths (`runtime`, `admin/src`), so the gate-pairing consumer tasks are queued upfront,
on the lookup's bump branches.

### Tasks

| Task | Repo | Title | Depends on | Hours | Complexity | Model |
|------|------|-------|-----------|-------|-----------|-------|
| codex-port-15.1 | app-vitals/agent | refactor: extract a PluginManager contract and shared reconcile from setup.ts | none | 8 | 5 | opus |
| codex-port-16.1 | app-vitals/agent | feat: add the Codex plugin manager | 15.1 | 7 | 4 | sonnet |
| codex-port-16.2 | app-vitals/agent | feat: select the plugin manager by runtime in boot, entrypoint and the sync gate | 16.1 | 4 | 3 | sonnet |
| codex-port-16.3 | app-vitals/agent | test: drive the Codex plugin manager against the real CLI in CI | 16.1 | 5 | 3 | sonnet |
| codex-port-17.1 | app-vitals/agent | feat: add the Codex rendering of the agent-platform plugin | none | 6 | 4 | sonnet |
| codex-port-17.2 | app-vitals/agent | feat: bake both manifests and make discovery and reporting runtime-aware | 17.1, 16.1 | 6 | 4 | sonnet |
| codex-port-18.1 | app-vitals/agent | feat: make the cron preCheck plugin lookup and the plugin version stamp runtime-aware | 16.1 | 5 | 3 | sonnet |
| codex-port-18.2 | app-vitals/agent | feat: report plugin runtime and installed plugin versions in /health and admin | 16.2, 17.2 | 6 | 4 | sonnet |
| codex-port-18.3 | app-vitals/agent | feat: make the admin Runtime card data-driven for both runtimes | none | 6 | 4 | sonnet |
| codex-port-19.1 | app-vitals/agent | docs: add the Codex plugin lifecycle docs | 16.2, 17.2, 18.1, 18.2, 18.3 | 3 | 2 | haiku |
| codex-port-19.2 | app-vitals/specialists | chore: adopt agent base image release | 15.1, 16.2, 17.2, 18.1, 18.2, 18.3 (`@released`) | 1 | 1 | haiku |
| codex-port-19.3 | app-vitals/shipwright | chore: adopt agent platform release | 15.1, 16.2, 17.2, 18.1, 18.2, 18.3 (`@released`) | 2 | 2 | haiku |

Priority is medium on every task. No tasks share a branch.

### Dependency Map

```
[START]
  ├─ codex-port-15.1 → 16.1 ─┬─ 16.2 ──────────────┐
  │                          ├─ 16.3                │
  │                          └─ 18.1                │
  ├─ codex-port-17.1 ────────┴─ 17.2 ── 18.2 (needs 16.2, 17.2)
  └─ codex-port-18.3
  16.2 + 17.2 + 18.1 + 18.2 + 18.3 → 19.1                                   (docs)
  15.1 + 16.2 + 17.2 + 18.1 + 18.2 + 18.3 (@released) → 19.2, 19.3                 (gate-pairing bumps)
```

All twelve tasks are safe to deploy standalone: yes.

### Not carried

- Cron prompt and `subagent_type` dispatch (P5), TOML custom agents (moved to P5, conditional), the dogfood pass (P6).
- Plugin hooks, per-runtime admin plugin rows, per-plugin pinned versions.

### Decision Log

- Both manifests in one baked directory (owner chose it over per-runtime directories): one marketplace name and one
  default `agent-platform@app-vitals-agent` row serve either runtime.
- TOML custom agents moved from P4 to P5 (owner): dispatch design decides whether they are needed.
- The admin Runtime card is data-driven for both runtimes (owner asked after seeing it show only Codex fields).
- `plugin add` is install and update on Codex (no `plugin update` exists); the version comes from its JSON result.
- `marketplace upgrade` only for Git marketplaces: a local path is local even when it is a git repository
  (tested), and baked directories update when the image rolls out.
- Source or ref change is remove and re-add (Codex refuses a marketplace name from a different source).
- Stale version directories are pruned after an add; the ledger is keyed per runtime.
- `@released` edges on 19.2 and 19.3 verified against the upstream repo: `app-vitals/agent` tasks `8.1`, `8.2`,
  `13.1`, `13.4` and `14.1` are `deployed` with non-null `releasedAt`.
- Gate-pairing consumer tasks queued upfront (Pass 6 showed the gate asks for them when contract paths change),
  on the lookup's bump branches `chore/agent-base-tag` and `chore/platform-release`.

## Pass 8 — 2026-12-22 — specs 5 (addendum: runtime-aware provisioning, required env and error copy)

Spec: [`SPEC-0005.md`](./SPEC-0005.md). Pass 7 planned the admin Runtime card after the owner noticed it showed only
Codex fields. A survey of every other place in `app-vitals/agent` that checks for, requires, warns about, reports
or provisions Claude credentials found gaps the Pass 7 tasks do not cover. This pass adds three tasks and updates
three pending Pass 7 tasks in place. Home repo `app-vitals/shipwright`; target repos `app-vitals/shipwright`,
`app-vitals/agent` and `app-vitals/specialists`. P5 and P6 shift again (P5 is Pass 9, P6 is Pass 10).

### Survey findings (all in `app-vitals/agent`)

| Place | Location | Gap |
|-------|----------|-----|
| Missing-required-env warning | `lib/specialist-type.ts:28` (`requiredEnv: ["CLAUDE_CODE_OAUTH_TOKEN"]`), computed at `admin/src/agents.ts:551`, banner at `admin/src/admin-ui-pages.ts:2430-2434`, list count at `:3168`, API field `missingRequiredEnv` (`agents-api.ts:645`) | Claude-only. A Codex agent shows it forever; it also demands the OAuth token even when an Anthropic API key is set, and likely misfires for federated agents (not confirmed). |
| Create-agent form | `admin-ui-pages.ts:753-770` (`claudeCredentialFields`), handler `admin-ui.ts:2462-2599` | Claude credentials only; no runtime choice or Codex key at creation. |
| Create API and initial env | `agents-api.ts:3786, 3810`, `agents.ts:896, 1601-1605` | Accepts only `claudeCodeOauthToken` and `anthropicApiKey`. |
| Prerequisites copy | `admin-ui-pages.ts:817` | "A Claude API key or OAuth token". |
| Helm install notes | `charts/agent-platform/templates/_notes.tpl:118` | Tells the operator to set a Claude credential, no runtime. |
| Slack run error copy | `runtime/slack.ts:599-628` | "Anthropic API hiccup", "Auth failure with Anthropic", "Claude returned an error". A `RunErrorClassifier` hook exists (`slack.ts:578`), but no Codex classifier is wired at the runner construction in `boot.ts`. |
| Deletion checklist | `admin/src/agent-deletion-checklist.ts:59-61` | Revoke instructions for the Anthropic key and OAuth token, none for `CODEX_API_KEY`. |
| Docs | `configuration-agent.md`, `admin-service.md`, `agent-api.md`, `self-serve.md`, `admin-console-glossary.md` | Describe Claude credentials only. |

Checked and fine: `runtime/config.ts` reads the credentials as optional, `lib/child-env.ts` and
`lib/secret-env-vars.ts` already scope `CODEX_API_KEY` (Pass 5), and the federation guard
(`admin/src/anthropic-credential-guard.ts`, `agents.ts:1190`) only concerns Anthropic credentials.

### Design

**Provisioning (20.1).** The create-agent form gets a runtime selector (default `claude`) and shows the selected
runtime's credential fields from the per-runtime field table that task 18.3 introduces in
`agent-runtime-fields.ts`. The create API accepts `runtime` and `codexApiKey` as additive optional fields and writes
`SHIPWRIGHT_AGENT_RUNTIME`, `CODEX_MODEL` and `CODEX_API_KEY` as initial env rows next to the existing Claude ones.
The prerequisites list and the Helm notes become runtime-neutral. Under Anthropic federation the Claude fields stay
hidden and rejected exactly as today.

**Required env per runtime (20.2).** `requiredEnv` stays as the Claude default so nothing breaks, and the specialty
type gains an optional per-runtime map whose entries are a key or an any-of group (so a Claude agent is satisfied
by `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`, a Codex agent by `CODEX_API_KEY`).
`computeMissingRequiredEnv` reads the agent's runtime env row and uses that runtime's list, and an agent that uses
Anthropic workload identity federation is never reported missing a Claude credential. The API shape
(`missingRequiredEnv: string[]`) is unchanged, with an any-of group reported as "A or B". One behavior change for
Claude: an agent with only an Anthropic API key no longer shows the warning (today a false positive); the PR calls
it out.

**Error and revoke copy (20.3).** A Codex `RunErrorClassifier` (rate limit, overload, server error, auth failure
naming `CODEX_API_KEY`, the OpenAI status page) is wired where `boot.ts` builds both runners, chosen by the active
runtime, with a neutral fallback ("The agent runtime returned an error"). Claude's wording stays the default for
Claude runs. The deletion checklist gets a `CODEX_API_KEY` instruction (revoke it in the OpenAI platform API keys
page).

**Updates to pending Pass 7 tasks.** `19.1` (docs) also covers `configuration-agent.md`, `admin-service.md`,
`agent-api.md`, `self-serve.md` and `admin-console-glossary.md` and depends on the three new tasks. `19.2` and
`19.3` (gate-pairing bumps) gain the three new tasks as `@released` dependencies.

#### Test reasoning

- Provisioning: unit tests for the create input to initial env mapping (both runtimes, federation), smoke tests for
  the rendered create form and the create endpoint for each runtime, a chart notes content test.
- Required env: a unit matrix (runtime x credentials present x federation) over `computeMissingRequiredEnv`, and a
  smoke test for the banner and the list count under each runtime.
- Error copy: unit tests per status for the Codex classifier and the fallback, the existing Slack tests unchanged
  for Claude, and a unit test for the checklist entry.

### Breaking Change Scan

All three tasks are additive: `requiredEnv` keeps its meaning and gains an optional sibling, the create API gains
optional fields, the `missingRequiredEnv` API shape is unchanged, and the Slack classifier hook already exists.
The one behavior change is the removal of a false-positive warning for Claude agents that use an API key. Consumers
of the changed surfaces: `lib/specialist-type.ts` is read by `admin/src/agents.ts` and the specialty registry only
(`specialists` and `vitals-os` do not read `requiredEnv`). Safe to deploy standalone: yes, each task. The new tasks
touch the agent contract paths (`lib`, `admin/src`, `runtime`), so the two pending bump tasks wait for them.

### Tasks

| Task | Repo | Title | Depends on | Hours | Complexity | Model |
|------|------|-------|-----------|-------|-----------|-------|
| codex-port-20.1 | app-vitals/agent | feat: make agent provisioning runtime-aware | 18.3 | 6 | 4 | sonnet |
| codex-port-20.2 | app-vitals/agent | feat: make the required-env check per runtime | none | 5 | 3 | sonnet |
| codex-port-20.3 | app-vitals/agent | feat: add runtime-aware run error wording and revoke instructions | none | 4 | 3 | sonnet |

Updated in place (pending): `codex-port-19.1` (docs scope and dependencies), `codex-port-19.2` and
`codex-port-19.3` (add `20.1`, `20.2`, `20.3` as `@released` dependencies; Pass 7 review also added `18.1`
`@released`, since it changes the cron preCheck lookup and the context stamp).

Priority is medium on every new task. No tasks share a branch.

### Dependency Map

```
codex-port-18.3 → 20.1
codex-port-20.2, 20.3 (no deps)
20.1 + 20.2 + 20.3 → 19.1 (docs), and (@released) → 19.2, 19.3 (bumps)
```

All three tasks are safe to deploy standalone: yes.

### Decision Log

- Addendum pass, not folded into Pass 7 tasks: the Pass 7 tasks are scoped and independently reviewable; the
  survey gaps are separate surfaces (provisioning, required env, error copy). Only the three close-out tasks are
  updated in place.
- Required env uses any-of groups and the agent's runtime row; the Claude API-key-only false positive is fixed as
  part of it and flagged in the PR.
- Federated agents are never reported missing a Claude credential (the guard already forbids setting one).
- Codex error wording is selected by the active runtime through the existing classifier hook; Claude's stays the
  default.
- `@released` edges on `19.2`/`19.3` keep their evidence from Pass 7 (recent `app-vitals/agent` tasks `8.1`, `8.2`,
  `13.1`, `13.4`, `14.1` are `deployed` with non-null `releasedAt`).

## Pass 9 — 2026-12-22 — specs 6 (roadmap phase P5: Codex invocation and subagent dispatch)

Spec: [`SPEC-0006.md`](./SPEC-0006.md). Home repo `app-vitals/shipwright`; target repos `app-vitals/shipwright`,
`app-vitals/agent` and `app-vitals/specialists`. Pass 8 was the credential-surface addendum for P4, so P5 is Pass 9
and P6 is Pass 10.

### Design

**Invocation form (milestone 21).** The Codex `cmd` token in `lib/plugin-gen/targets/codex.ts` renders
`$plugin:name` (it renders `plugin:name` today, without the `$`), so the Codex rendering of skill prose names the
form Codex expands. A new optional `RuntimeAdapter.formatInvocation(prompt)` hook is applied inside the adapter's
`buildArgs`, the single choke point every runtime prompt passes through (cron rows, the loop's own prompts, Slack,
chat, resumes, preCheck output). The Claude adapter is the identity. The Codex adapter rewrites `/plugin:skill`
tokens to `$plugin:skill` wherever they start a word, leaves paths, URLs, fenced code, `[Cron job: id]` headers and
`[preclaim:id:sha]` tokens alone, and leaves an existing `$` form alone. Stored prompts stay canonical, so no
database rewrite and a runtime change needs no reseed.

**Wiring and fixes (milestone 22).** The Codex runner is registered in `createDispatchingRunner` at both
construction sites in `boot.ts` (main and chat runner). The Codex `waiting-and-polling` fragment is corrected:
`codex exec` ends when the parent's turn ends and drops any spawned subagent unless the model calls `wait_agent`
(tested), so the fragment tells the model to wait on all targets with a generous `timeout_ms`, re-wait on timeout,
and never end the turn with live subagents. The generated `AGENTS.md` gets a "Model tiers" section from a static
table (haiku `gpt-6-luna`, sonnet `gpt-6.2-sol`, opus `gpt-6.3-astra`) kept in one module. Run telemetry maps
Codex `collab_tool_call` items (`spawn_agent`, `wait`) to the neutral dispatch block the gate already counts,
taking the dispatch type from the first `$plugin:skill` mention in the spawn prompt (`general-purpose` when there is
none), once per spawn.

**Real-model smoke (milestone 23).** The Codex smoke script gains a dispatch scenario: a toy skill that spawns two
subagents with a `$toy:child` mention and waits. A HITL task runs it with a real key and commits the fixtures.

**Adoption (milestone 24).** The two gate-pairing bump tasks, on the lookup's bump branches.

**Codex content (milestone 25).** The Codex dispatch fragments in `plugin-src/fragments/codex/` are rewritten for the
real tools: dispatch is `spawn_agent` with a `message` that begins with the qualified `$shipwright:<type>` mention
(a `general-purpose` type has no mention), `model` set to a slug (a tier name is looked up in the Model tiers
section, a slug passes through), parallel fan-out as several `spawn_agent` calls in one turn followed by a single
`wait_agent` on all targets, the child's final message as the result, an explicit "spawn only because this skill
says so" (the tool refuses otherwise), and the same skip-reason markers as Claude on failure. `type@model` config
strings are parsed as on Claude. The phase methodology config validation accepts Codex slugs next to the tier
names. The `dev-command` skill gets a Codex fragment that runs task description commands in the `$` form. The Codex
rendering of the five dispatching skills is reviewed end to end against the real tool names.

#### Test reasoning

- Adapter hook: unit tests over leading, header-prefixed, later-line, mid-sentence and multiple tokens, plus
  untouched paths, URLs, fenced code, `[preclaim:...]`, an existing `$` form, and the Claude identity. The
  adapter-contract suite covers both adapters.
- Wiring: an integration test through the boot wiring with a fake spawner for each runtime and a live runtime flip.
- Telemetry: unit tests over event shapes captured from the real CLI (spawn, wait, a failed spawn, a spawn with no
  mention), then re-asserted against the real fixtures from the HITL smoke.
- Content: tests that the rewritten Codex fragments name `spawn_agent` and `wait_agent`, that no dispatching skill's
  Codex rendering contains Claude-only wording, and that the forbidden-string check stays at zero.

### Breaking Change Scan

The adapter interface gains an optional method and the `cmd` token's Codex output changes. Consumers:

| Consumer | Location | Effect |
|----------|----------|--------|
| `RuntimeAdapter` implementers | `agent/runtime/claude-adapter.ts`, `codex.ts`, the contract suite | optional method; Claude is the identity |
| Codex `cmd` token output | `agent/lib/plugin-gen/targets/codex.ts:140`, `codex.unit.test.ts`; the Codex renderings of `agent-platform` and the workspace templates; `shipwright/plugins/shipwright/codex/**` | `plugin:name` becomes `$plugin:name`; the renderings are regenerated and the drift gates pass |
| Stored cron prompts and the loop's commands | `shipwright/admin/src/coding/coding-specialty-defaults.ts`, `agent/admin/src/agent-cron-jobs.ts`, `agent/src/coding/loop-orchestrator.ts` | unchanged; they stay canonical and the adapter translates |
| Phase methodology validation | `shipwright/admin/src/coding/agent-phase-methodology.ts` | accepts more values; nothing is rejected that was accepted |
| Dispatch gate | `agent/src/coding/dispatch-gate*.ts`, `runtime/run-telemetry.ts` | Codex runs now produce dispatch rows; Claude rows unchanged |

`specialists` and `vitals-os` do not use these. Safe to deploy standalone: yes, each task. The adapter, wiring,
telemetry and `lib` tasks touch the agent contract paths, so the gate-pairing bumps are queued upfront.

### Tasks

| Task | Repo | Title | Depends on | Hours | Complexity | Model |
|------|------|-------|-----------|-------|-----------|-------|
| codex-port-21.1 | app-vitals/agent | feat: render $plugin:name for the codex cmd token in plugin-gen | none | 3 | 2 | haiku |
| codex-port-21.2 | app-vitals/agent | feat: translate /plugin:skill invocations in the Codex adapter | none | 5 | 3 | sonnet |
| codex-port-22.1 | app-vitals/agent | fix: wire the Codex runner into the dispatching runner at boot | none | 4 | 3 | sonnet |
| codex-port-22.2 | app-vitals/agent | fix: correct the Codex waiting fragment to require wait_agent | none | 2 | 2 | haiku |
| codex-port-22.3 | app-vitals/agent | feat: add the model tiers table to the assembled Codex AGENTS.md | none | 4 | 3 | sonnet |
| codex-port-22.4 | app-vitals/agent | feat: report Codex subagent spawns as dispatches in run telemetry | none | 6 | 4 | sonnet |
| codex-port-23.1 | app-vitals/agent | test: add a dispatch scenario to the Codex smoke script | 22.4 | 4 | 3 | sonnet |
| codex-port-23.2 | app-vitals/agent | chore: run the dispatch smoke with a real key and commit fixtures (HITL) | 23.1, 22.1, 22.3 | 2 | 2 | haiku |
| codex-port-24.1 | app-vitals/specialists | chore: adopt agent base image release | 21.1, 21.2, 22.1, 22.2, 22.3, 22.4 (`@released`) | 1 | 1 | haiku |
| codex-port-24.2 | app-vitals/shipwright | chore: adopt agent platform release | 21.1, 21.2, 22.1, 22.2, 22.3, 22.4 (`@released`) | 2 | 2 | haiku |
| codex-port-25.1 | app-vitals/shipwright | feat: rewrite the Codex dispatch fragments for the real Codex tools | 24.2 | 7 | 5 | opus |
| codex-port-25.2 | app-vitals/shipwright | feat: accept Codex model slugs in the phase methodology config | none | 3 | 2 | haiku |
| codex-port-25.3 | app-vitals/shipwright | feat: make dev-command run task description commands in the Codex form | 24.2 | 3 | 2 | haiku |
| codex-port-25.4 | app-vitals/shipwright | chore: review the Codex rendering of every skill that includes the agent-tool fragment (plan-session, review, dev-task, patch, prd, research and learn-dream) | 25.1, 25.3 | 5 | 3 | sonnet |
| codex-port-25.5 | app-vitals/shipwright | docs: document the Codex invocation form and dispatch | 25.1, 25.2, 25.3 | 3 | 2 | haiku |

Priority is medium on every task. No tasks share a branch.

### Dependency Map

```
[START]
  ├─ codex-port-21.1, 21.2, 22.1, 22.2, 22.3   (no deps)
  ├─ codex-port-22.4 → 23.1 ─┐
  │                          ├─ 23.2 (HITL, also needs 22.1, 22.3)
  └─ 22.1, 22.3 ─────────────┘
  21.1 + 21.2 + 22.1 + 22.2 + 22.3 + 22.4 (@released) → 24.1 (specialists), 24.2 (shipwright, chore/platform-release)
  24.2 → 25.1, 25.3        25.2 (no deps)
  25.1 + 25.3 → 25.4 (review)       25.1 + 25.2 + 25.3 → 25.5 (docs)
```

All fifteen tasks are safe to deploy standalone: yes.

### Not carried

- Routing tasks to agents by runtime: tasks stay runtime-neutral and each agent runs its own phases.
- Model aliases, floating to the latest model, admin tier fields and boot-time catalog validation: later.
- Abstracting the model names beyond Claude's tiers: later.
- `scripts/hitl.ts` (stays Claude-only), TOML custom agents (dropped), the loop's `pluginCommandExists` (it checks the
  canonical form against the source skills and needs no change), and the qualified-name text in `stated-reasons.md`,
  the unblock skill and the dispatch gate (Codex skills are also `shipwright:<name>`).

### Decision Log

- Skills only for subagents; TOML custom agents dropped (owner), because the spawn tool takes a per-call `model`
  and a role would only add naming and an install step.
- Canonical `/shipwright:` stored, translated to `$` in the adapter (tested: `$` expands anywhere, `/` never does).
- Codex config uses full slugs, no aliases or floating (owner); a tier table is acceptable and maintenance is later
  work (owner). Task tiers stay runtime-neutral, so no cross-agent routing is needed.
- Subagent dispatch stays in this pass (it was in the roadmap and the pipeline skills need it); routing is out.
- The existing Codex waiting fragment is corrected; it contradicted the tested behavior.
- Gate-pairing bumps queued upfront; `@released` evidence verified: `app-vitals/agent` tasks `16.1`, `17.2`, `20.1`,
  `20.3` are `deployed` with non-null `releasedAt`. `24.2` carries the `@released` edges, so it takes the lookup's
  bump branch `chore/platform-release`; the shipwright work tasks depend on it with plain edges.

## Pass 10 — 2026-12-23 — specs 7 (addendum: bake the Codex marketplace manifest into the agent image)

Spec: [`SPEC-0007.md`](./SPEC-0007.md). Home repo and only target `app-vitals/shipwright`. Source: the review of
#6793, which flagged the gap after platform 14.16.0 made the Codex runtime reachable.

### Design

`agent/Dockerfile` copies `.claude-plugin/` in two places (stamp stage line 40, runtime stage line 58) and sets
`SHIPWRIGHT_REPO_ROOT=/app`. Add `COPY .agents/ ./.agents/` to the stamp stage and
`COPY --from=stamp --chown=1000:1000 /app/.agents ./.agents` next to the runtime-stage `.claude-plugin` copy.
`plugins/` is already copied whole, so `plugins/shipwright/.codex-plugin/` is in the image.

`scripts/sync-version.ts` stamps only the Claude manifests. The task reads it and, if the Codex plugin manifest is
not stamped, adds it to the stamped set with a unit test; if it is already covered, it records that in the PR.

#### Test reasoning

Content layer. `agent-platform-image.content.test.ts` already asserts the `.claude-plugin` copies in one `needle`
list; the new `.agents` needles join it. Any stamping change gets a unit test in the existing `sync-version` test.

### Breaking Change Scan

Additive only: a new `COPY` and (at most) one more stamped file. No consumer changes.

### Tasks

| Task | Repo | Title | Depends on | Hours | Complexity | Model |
|---|---|---|---|---|---|---|
| codex-port-26.1 | app-vitals/shipwright | fix: bake the Codex marketplace manifest into the agent image | none | 2 | 2 | haiku |

Priority is medium. No bundle. Safe to deploy standalone: yes.

### Dependency Map

```
[START]
  └─ codex-port-26.1 (no deps)
```

### Not carried

- A real Codex-runtime image smoke: needs a key; `codex-port-23.2` covers it.

### Decision Log

- Own spec (SPEC-0007) rather than an untracked task, so the task links to a spec and the review finding is kept.
- One task, not two: the Dockerfile copy and the stamping check share a test file and a PR.
- Branch `fix/codex-port-26-1-bake-codex-manifest`; the PR #6793 branch `chore/platform-release` is the conductor's.
