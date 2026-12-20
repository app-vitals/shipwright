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
