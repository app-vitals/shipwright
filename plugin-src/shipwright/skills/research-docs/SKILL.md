---
name: research-docs
description: Analyze codebase and generate or update project documentation
argument-hint: "[module-or-topic | --auto --repo org/repo]"
---

# Research Docs

Analyze the codebase, audit existing documentation, identify gaps and stale content, then generate or update docs. Like `/init` but for the `docs/` directory.

If `{% args %}` contains `--auto`, run in **auto mode** — unattended, cron-safe, no user confirmation prompts. Otherwise, run the interactive mode below. In auto mode, `--repo org/repo` is required and names the one repo to process (see Step A0).

If `{% args %}` is provided without `--auto`, focus on just that module or topic. Otherwise, audit the entire project.

## Patrol contract

- **Goal:** `docs-freshness`: docs match the code.
- **Scan:** `research-docs --auto` (Steps A1 to A4). Changes no code.
- **Fix:** Same command (Steps A5 to A7) updates stale docs and queues routed tasks.
- **Ratchet metric:** None.
- **Readiness check:** e.g. `docs-fresh`, `readme-present`.

---

## Auto Mode (`--auto`)

When `{% args %}` includes `--auto`, skip all interactive steps. Run the following steps in sequence, then stop. Do NOT enter the Interactive Mode steps.

Auto mode runs for exactly one repo, named by `--repo org/repo` (queued per repo by the admin system-cron scheduler). Steps A1-A8 run scoped to that repo's own run history (task-store `RepoCronRun` records for `docs-freshness`) and git history, and Step A9 prints the summary. This follows the system-cron contract in `docs/task-store.md`: one task per repo with `--repo {repo}` required, scan then queue in that one task (A1-A6 scan and update docs, A5.5/A7 queue follow-on tasks), and exactly one run record per run (A8). No agent-local `state/` files are read or written.

### Step A0: Confirm Auto Mode and Resolve the Repo

Check that `--auto` is present in `{% args %}`. Print:

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
RESEARCH-DOCS AUTO RUN
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Mode: auto (unattended)
```

`--repo org/repo` is required in auto mode. If `{% args %}` does not contain it, print the following and stop without scanning `repos/` or doing any work:

```
Usage: {% cmd shipwright:research-docs %} --auto --repo org/repo
```

Find the repo's clone by matching each `repos/*/`'s `git remote get-url origin` against `org/repo`; if none matches, clone it (`git clone https://github.com/{org}/{repo}.git repos/{repo}`). Then `git -C repos/{dirname} pull`. The local clone directory is `repos/{dirname}` (not necessarily the `org/repo` string). Rely on the per-repo freshness gate (Step A1 last-synced commit and the Step A2 diff) so a repo with no source changes since its last recorded run is a no-op.

`cd` into `repos/{dirname}` and run Steps A1-A8 below scoped to that repo (all relative paths in A1-A8 — `docs/*.md`, `git diff`, etc. — resolve against that repo's working directory). A repo with no `docs/` directory is skipped cleanly: do not create `docs/`, do not read or record a run, do not emit a per-repo section for it in Step A9 beyond a one-line "skipped (no docs/)" note. After the last repo, `cd` back and print the aggregated Step A9 summary once.

### Step A1: Find the Last-Synced Commit

The last-synced point comes from the run history, not a local file. Ask the shared recorder for this repo's prior state (equivalent to `GET /cron-runs/latest?cronId=docs-freshness` for the repo):

```bash
bun {% plugin_root %}/scripts/cron-run-recorder.ts prior --cron docs-freshness --repo {org/repo} --legacy-shape docs-last-synced
```

It prints `{latest, findings, imported}`. Use `latest.commitSha` as the last-synced SHA. `latest` is the newest `ok` or `no_op` run (a `no_op` run means the docs were already current at that commit); `failed` runs are never returned, so they never advance the point.

One-time import: if the repo has no run yet and a legacy `state/docs-last-synced.json` exists, the `--legacy-shape docs-last-synced` flag makes the recorder import its `sha` as the first run's commit, and the legacy file is deleted after the import succeeds. This is the only place `state/docs-last-synced.json` is touched; auto mode never reads or writes it otherwise.

If there is no prior run and no legacy file (the first run), treat all source files as changed (full audit scope — no SHA filter applied).

Store: `ANCHOR_SHA={latest.commitSha, or empty string on the first run}`

### Step A2: Find Changed Source Files

If `ANCHOR_SHA` is set, get the list of source files changed since the last recorded run:

```bash
git diff --name-only {ANCHOR_SHA}...HEAD
```

Filter to source files only (exclude `docs/`, `state/`, `.github/`). Store as `CHANGED_FILES`.

If `ANCHOR_SHA` is empty (first run), set `CHANGED_FILES` to all source files (full scope).

### Step A3: Filter Docs to Candidates

For each file in `docs/*.md`:

- Extract changed filenames, changed base names, and key symbols from `CHANGED_FILES`
- `grep` the doc file for any of those names
- If at least one match is found, the doc is a **candidate** for staleness check

This is the same scoping logic as `agents/docs-refresher.md` — only docs with overlap enter the staleness check. `docs/test-readiness/` files are always excluded (read-only).

If `ANCHOR_SHA` is empty (full scope), all `docs/*.md` files are candidates.

### Step A4: Staleness Check on Candidates

For each candidate doc, run the staleness check from `references/doc-refresh-recipe.md` Part 1 (Staleness Detection).

Mark each as **current**, **stale**, or **untouched**.

### Step A5: Update Stale Docs (No Confirmation)

For each stale candidate, apply `references/doc-refresh-recipe.md` Part 2 (Section Rewrite) directly — no user confirmation, no "Proceed?" gate.

Use the `Edit` tool for section-level changes; fall back to `Write` only for the `docs/testing.md` re-digest case.

### Step A5.5: Auto Mode Quality Pass

Run immediately after Step A5, against each doc Step A5 just touched (stale candidates that were rewritten — not the full candidate set, and never a doc Step A5 left untouched).

Apply the same four checks defined in Interactive Mode Step 6.5 (Quality Pass) — 6.5a Canonical-Source Duplication, 6.5b Literal/Prose Mismatch, 6.5c Mechanism-Honesty, 6.5d Measured Values — to each rewritten doc. Auto mode never edits based on a hit: file a task instead. Never an auto-edit.

For each hit, file **one** task-store task, routed per "Finding routing" below, via the same `/tasks/bulk` mechanism Step A7 already uses (the same endpoint, same auth header — do not invent a second endpoint):

```bash
curl -sf -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  -H "Content-Type: application/json" \
  "$SHIPWRIGHT_TASK_STORE_URL/tasks/bulk" \
  --data-binary @/tmp/quality-pass-tasks.json | jq .
```

**Cron origin stamp (every A5.5 task, including the size-governance tasks below):** each task payload also carries `originKind: "cron"`, `originRef: "docs-freshness"` (the `docs-freshness` system-cron definition id — hard-coded here, nothing is passed in by the scheduler), `source: "docs-freshness"`, and `repo` (the `org/repo` from `--repo`) — add `source` and `repo` if missing. This lets follow-on tasks be counted per cron.

Task titles, one shape per check:

- 6.5a hit → `title: "Review {doc} for canonical-source duplication"`
- 6.5b hit → `title: "Review {doc} for literal/prose mismatch"`
- 6.5c hit → `title: "Review {doc} for convention missing named mechanism"`
- 6.5d hit → `title: "Review {doc} for observed measured value"`

Each quality-flag task is a **review**-route task: `kind: "dev"`, `hitl` unset, `status: "blocked"` with `blockedReason: "needs-review: <the specific question, e.g. which of the two docs is canonical>"` and `reasonCode: "needs_review"` (these flags need human judgment before an agent edits). Also: `layer: "CLI"`, `session: "docs-freshness-cron"`, `branch: "docs/{doc-slug}-{YYYYMMDD}"` — `{doc-slug}` is the doc's path/basename minus extension, kebab-cased (e.g. `docs/api-billing.md` → `api-billing`), and `{YYYYMMDD}` is the current run's UTC date (`date -u +%Y%m%d`), so e.g. `docs/api-billing-20260909`. Compute this once per doc and reuse it for every hit filed against that doc in this run. **The `branch` field is required** — `{% cmd shipwright:dev-task %}` refuses to proceed on any task with no `branch` set (it can't create a worktree) and blocks it with `status: "blocked"` instead, so a task filed here without one silently stalls until a human notices and backfills it by hand. The `{YYYYMMDD}` suffix also keeps re-runs collision-free: without it, a doc flagged again on a later cron run would reuse the exact same branch name as a prior run, which can 409 on worktree creation or silently reuse a stale branch.

Track a running count of tasks filed this way for the current repo — this becomes the `Quality flags tasked` figure in Step A9's per-repo summary.

After the quality-pass checks above, also check the doc's resulting **line count** against the hard threshold defined in Interactive Mode Step 6.6 (Size Governance) — 200 lines. Reuse that step's threshold, its scope rule (`docs/*.md` only — never `plugins/shipwright/` command/skill files), its spec-detection logic, and its section-grouping logic rather than re-deriving any of them here.

**Over 200 lines: apply the same three-branch decision tree Step 6.6 defines** — first check whether the doc primarily documents an HTTP API (routes, params, request/response shapes) that has a corresponding generated OpenAPI spec in the repo, using the same `Glob`/`Grep` discovery Step 6.6 uses — then take exactly one branch. Auto mode never trims a doc, never creates a split file, and never applies a pointer-conversion itself: every branch files **one** task-store task (routed as noted per branch) via the same `/tasks/bulk` mechanism used above (same endpoint, same auth header — no second endpoint).

1. **Spec-backed, and the spec's routes already carry adequate descriptions** → file a **pointer-conversion** task instead of a split task:
   - `title: "Convert {doc} to a pointer to {spec} — exceeds {N} lines"`
   - `description`: which endpoint/param/response tables the spec already covers and can therefore be dropped, and which prose must be kept (the auth model, field semantics not expressible in OpenAPI, cross-cutting gotchas) — the same DOA-4 pattern Step 6.6 cites for `docs/agent-api.md` and `docs/agent-api-ops.md`
   - **auto** route (`kind: "dev"`, `status: "pending"` — required, `/tasks/bulk` rejects a task without it with a 400 — `hitl: false`), `layer: "CLI"`, `session: "docs-freshness-cron"`, `branch: "docs/{doc-slug}-{YYYYMMDD}"` — same doc-slug/date computation as the quality-pass tasks above, for the doc being converted (**required**, see that step's note on why an unbranched task stalls silently)
2. **Spec-backed, but the spec isn't enriched** (routes exist but lack descriptions worth pointing to) → file the split task below, and state in its `description` that enriching the spec's route descriptions is a prerequisite for pointer-conversion on a future pass.
3. **No spec exists** → file the split task below unchanged.

**Split task** (branches 2 and 3 only):

- `title: "Split {doc} — exceeds {N} lines"`
- `description`: a best-effort section-grouping suggestion — which `##`/`###` sections would move to a new sub-topic doc, grouped by topic, following the same grouping approach as Step 6.6 — plus, for branch 2, the spec-enrichment prerequisite note above
- **review** route (`kind: "dev"`, `status: "blocked"`, `blockedReason: "needs-review: <how should the sections be grouped?>"`, `reasonCode: "needs_review"` — the grouping needs judgment), `layer: "CLI"`, `session: "docs-freshness-cron"`, `branch: "docs/{doc-slug}-{YYYYMMDD}"` — same doc-slug/date computation as the quality-pass tasks above, for the doc being split (**required**, see that step's note on why an unbranched task stalls silently)

Track a running count of size-governance tasks filed this way for the current repo — split proposals and pointer-conversion proposals alike, since each oversized doc yields exactly one of the two. That combined count becomes the `Split proposals tasked` figure in Step A9's per-repo summary.

### Finding routing (auto / review / plan)

Every task filed by Steps A5.5 and A7 is routed one of three ways, per the finding-routing contract in `docs/task-store.md` and the task-store skill. Routing is decided at filing time; the origin stamp, `session`, `layer` and `branch` rules in those steps apply to all three routes.

| Route | Task shape | docs-freshness criteria |
|---|---|---|
| **auto** | `kind: "dev"`, `status: "pending"`, `hitl: false` | Obvious scope and an obvious fix: a missing-doc `Document {module} module` task, or a spec-backed pointer-conversion task |
| **review** | `kind: "dev"`, `status: "blocked"`, `blockedReason: "needs-review: <specific question>"`, `reasonCode: "needs_review"`, never `hitl: true` | Needs human judgment before an agent acts: quality-pass flags (6.5a-d), split proposals, and `Document {concern} conventions` tasks (whether the concern deserves a doc and its scope is a judgment call) |
| **plan** | `kind: "prd"`, `hitl: true`, description = draft problem statement plus the findings | Multi-doc or architectural: one root cause spanning three or more docs, a restructure of the docs layout, or a missing-doc cluster covering a whole subsystem. File one `prd` task for the cluster instead of one task per doc |

A `prd` task for the plan route is the only task that carries `hitl: true`, because a human runs it through `{% cmd shipwright:prd %}` or `{% cmd shipwright:plan-session %}`. In short, no `hitl: true` dev task is emitted by this command. Review tasks are created directly as `blocked` (never briefly ready) and a human releases them with `POST /tasks/{id}/unblock`. Keep a running count per route for the run record (Step A8): `autoTasks`, `reviewTasks`, `planTasks`.

### Step A6: Update {% context_file %} References

Check if `{% context_file %}` has a reference or docs section (patterns: `@docs/`, `docs/`, or a "Reference" heading).

If it does:
- Add entries for any newly-covered docs (files created or scope expanded)
- Remove entries pointing to docs that no longer exist

If it doesn't, skip this step.

### Step A7: Task Out Missing Docs

For any module that has no corresponding doc (identified by scanning for modules without a `docs/{module}.md` counterpart among the changed source files):

Do NOT generate the doc automatically. Instead, write a follow-on task via the task store API, routed per "Finding routing" above:

```bash
curl -sf -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  -H "Content-Type: application/json" \
  "$SHIPWRIGHT_TASK_STORE_URL/tasks/bulk" \
  --data-binary @/tmp/missing-docs-tasks.json | jq .
```

Every A7 task payload (structural and concern-based) also carries the same cron origin stamp as Step A5.5: `originKind: "cron"`, `originRef: "docs-freshness"`, `source: "docs-freshness"`, and `repo` — add `source` and `repo` if missing.

Each missing module produces one **auto**-route task with: `title: "Document {module} module"`, `kind: "dev"`, `hitl: false`, `layer: "CLI"`, `session: "docs-freshness-cron"`, `status: "pending"` (required — `/tasks/bulk` rejects a task without it with a 400), `branch: "docs/{module-slug}-{YYYYMMDD}"` — `{module-slug}` is the module name kebab-cased: lowercased, with every `/` and run of whitespace collapsed to a single `-`, so the slug is always one flat segment and never a nested git ref (e.g. `api/billing` → `api-billing`, giving `docs/api-billing-20260909`). `{YYYYMMDD}` is the run's UTC date (`date -u +%Y%m%d`), same computation Step A5.5 uses. **The `branch` field is required** — see Step A5.5's note on why an unbranched task stalls silently on `{% cmd shipwright:dev-task %}`.

Additionally, run the Step 3a cross-cutting concerns checklist (same seven categories, same material-presence verification procedure), scoped to `CHANGED_FILES` — the same scoping A7's structural check above already uses. For each concern category verified materially present in `CHANGED_FILES` with no matching doc, union one more task into the same `/tmp/missing-docs-tasks.json` payload before it's posted: `title: "Document {concern} conventions"` as a **review**-route task (`kind: "dev"`, `status: "blocked"`, `blockedReason: "needs-review: <should {concern} get its own doc, and with what scope?>"`, `reasonCode: "needs_review"`), `layer: "CLI"`, `session: "docs-freshness-cron"`, `branch: "docs/{concern-slug}-{YYYYMMDD}"` — `{concern-slug}` is the concern category name kebab-cased by the same rule as `{module-slug}` above: every `/` and run of whitespace collapses to a single `-`, producing one flat segment rather than a nested git ref (e.g. `authorization/access-control` → `authorization-access-control`, and `secrets/credential rotation` → `secrets-credential-rotation`, giving `docs/secrets-credential-rotation-20260909`), same UTC-date computation as above — same session as the structural tasks above, so both are queryable together by downstream tooling. The `"Document {concern} conventions"` title distinguishes concern-based tasks from the structural `"Document {module} module"` tasks in the same payload. If no concern qualifies, the payload is unchanged from the structural-only set. If the missing modules or concerns cluster into a subsystem-wide gap (see the plan route above), file one `kind: "prd"`, `hitl: true` task for the cluster in the same payload instead of the individual tasks.

### Step A7.5: Commit and Open PR (Only on Material Change)

After all doc updates are complete for this repo (Steps A5 and A6), commit and open a PR for the doc-refresh changes, scoped to this repo's working directory. A docs PR is opened only on material change, using the shared checker `{% plugin_root %}/scripts/check-patrol-docs.ts` (the same one the patrol skills use before committing a patrol doc). The checker is built for a single `docs/patrols/<patrol>.md`, so its 150-line / count-table / run-history `violations` rules do not apply to the multi-file refresh (docs have their own 200-line governance in A5.5). What is reused is the `materiallyChanged` result: a timestamp-only change or a pure reorder is not material.

First, check whether there are any changes to commit:

```bash
git status --porcelain -- docs/ {% context_file %}
```

If this prints nothing, there is nothing to commit — print `⏭ No doc changes to commit — skipping PR-open step` and continue to Step A8.

Otherwise, apply the checker per changed doc: for each changed file (modified, not newly created — a new file is always material), write its `HEAD` version to a temp file (`git show HEAD:{doc} > /tmp/{slug}.current.md`) and run:

```bash
bun {% plugin_root %}/scripts/check-patrol-docs.ts {doc} /tmp/{slug}.current.md
```

Read `materiallyChanged` from the JSON (ignore its `violations` and exit code). `{% context_file %}` reference additions or removals count as material. If no doc is materially changed, discard the cosmetic edits (`git checkout -- docs/ {% context_file %}`), print `⏭ No doc is materially changed — skipping PR-open step`, and continue to Step A8. Otherwise create a dedicated branch, commit, push, and open a PR with the shipwright label:

**Readiness badge (only here, after the material-change decision).** The badge never counts toward materiality and never opens a PR by itself: the checks above ran without it, so a badge-only difference is discarded with everything else in the no-material-change branch. In that branch the discard also covers the badge paths: `git checkout -- docs/ {% context_file %}` (plus `git checkout -- README.md` if it was rewritten; `docs/` covers tracked images) and remove untracked copies of the six images with `git clean -fdq -- docs/readiness-badges/`, leaving the working tree clean. Only docs-freshness updates the badge; a day's lag is accepted.

In the branch that opens the PR, before staging:

1. Read the repo's level from the latest `agent-readiness` run: `bun {% plugin_root %}/scripts/cron-run-recorder.ts prior --cron agent-readiness --repo {org/repo}` and take `latest.metrics.level`. If there is no `latest` (no agent-readiness run for the repo) or it has no `level`, write no badge: skip the rest of this block and change no README or image.
2. Rewrite the README badge line with `rewriteBadgeLine(readme, level)` from `{% plugin_root %}/scripts/readiness-badge.ts` (run via `bun -e`), writing `README.md` only if the text changed.
3. On first use, copy the six images from `badgeAssets()` (`source` under `{% plugin_root %}`, `destination` under `docs/readiness-badges/`) into the repo, skipping any already present.

```bash
YYYYMMDD=$(date -u +%Y%m%d)
git checkout -b docs/auto-refresh-$YYYYMMDD
git add docs/ {% context_file %}   # docs/ covers docs/readiness-badges/
git diff --quiet -- README.md || git add README.md   # only if step 2 rewrote it
git commit -m "docs: auto-refresh from docs-freshness cron"
git push -u origin docs/auto-refresh-$YYYYMMDD
gh label create shipwright --description "Opened by a Shipwright agent" --color 4F8EF7 --force
gh label create cron:docs-freshness --description "Opened by a Shipwright agent" --color 8B5CF6 --force
gh pr create --title "docs: auto-refresh ($YYYYMMDD)" --body "Automated doc refresh from docs-freshness cron run" --label shipwright --label cron:docs-freshness
```

The `gh label create` step uses `--force` to make it idempotent — it will upsert the label if it already exists rather than erroring. This allows reviewers to see this step in the command text without flagging it as a repeated mutation.

### Step A8: Record the Run

Every run records exactly one `RepoCronRun` through the shared recorder, including no-op and failed runs. Write the result file, then record (relative to the repo's working directory — see Step A0; the file is temporary, never a `state/` file):

```bash
cat > /tmp/docs-freshness-result.json <<EOF
{"outcome": "ok", "metrics": {"candidatesChecked": 0, "docsUpdated": 0, "docsCurrent": 0, "claudeMdUpdated": 0, "autoTasks": 0, "reviewTasks": 0, "planTasks": 0, "qualityFlags": 0, "splitProposals": 0, "docsPrOpened": 0}}
EOF
bun {% plugin_root %}/scripts/cron-run-recorder.ts record --cron docs-freshness --repo {org/repo} --commit "$(git rev-parse HEAD)" --result /tmp/docs-freshness-result.json
```

The result file is `{outcome: "ok" | "no_op" | "failed", metrics, machineState?, findings?}`:

- `outcome` is `"ok"` when docs were updated or tasks filed, `"no_op"` when nothing changed since the last recorded commit (A2 found no changed source files, or no candidate was stale and nothing was filed), and `"failed"` on error.
- `metrics` holds the counts above (`docsUpdated`, `autoTasks`, `reviewTasks`, `planTasks` per the routing step, and so on); every value must be a finite number (no strings, `NaN` or `null`).
- `machineState` and `findings` are optional; docs-freshness keeps none today.

Failure path: if any step errors after Step A0 (recorder `prior` call, git diff, a doc rewrite, task filing, PR creation), do not skip recording. Still run the `record` command with `outcome: "failed"` and the metrics gathered so far, then continue to Step A9 and report the error there. A `failed` run never advances the last-synced point (Step A1 only sees `ok` and `no_op` runs), so the next run re-covers the same range. The `--commit` is the repo's `HEAD` at the end of the run.

Each repo's run is recorded independently — recording repo A's run does not touch repo B's history.

After Step A8 (or skipping the repo for having no `docs/` directory), proceed to Step A9.

### Step A9: Auto Run Summary

Print one non-interactive summary aggregated across every repo processed, with a per-repo section:

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
AUTO RUN COMPLETE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Repos processed: {N}

{org/repo}:
  Candidates checked: {N docs}
  Updated: {list of updated docs, or "none"}
  Skipped (current): {list, or "none"}
  {% context_file %}: {updated | unchanged}
  Tasks created: {N missing-doc tasks, or "none"}
  Quality flags tasked: {N}
  Split proposals tasked: {N}
  Tasks routed: auto {N}, review {N}, plan {N}
  Run record: {outcome} at {HEAD SHA} → cron-run-recorder (docs-freshness)

{org/repo-2}: skipped (no docs/ directory)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```

Stop here. Do not enter the Interactive Mode steps below.

---

## Interactive Mode

The steps below run when `{% args %}` does **not** contain `--auto`. The interactive flow is unchanged — it prompts for confirmation before writing any files.

---

## Step 1: Detect Project Structure

Scan the project to build a structural map:

1. Read `{% context_file %}` for project overview, module list, and conventions
2. Read the project manifest (`package.json`, `Cargo.toml`, `go.mod`, `pyproject.toml`) for metadata
3. Glob for top-level source directories that represent modules or services. Common patterns:
   - Monorepo services: `accounts/`, `billing/`, `api/`, etc.
   - Single app layers: `src/api/`, `src/models/`, `src/services/`
   - Library packages: `packages/`, `crates/`, `internal/`
4. For each module/service directory, quickly scan for:
   - Route definitions (API endpoints)
   - Model/schema files (database models, types)
   - Entry points (index files, main files, server setup)
5. Identify the project type: monorepo with services, single app, library, CLI tool
6. Detect testing infrastructure as a first-class module category. Scan for:
   - Test runner configs: `vitest.config.*`, `jest.config.*`, `playwright.config.*`, `cypress.config.*`, `pytest.ini`, `pyproject.toml` (`[tool.pytest]` section), `bun.test.*`, `karma.conf.*`, `Makefile` test targets
   - Go-style inline tests: `*_test.go`
   - TypeScript/JS test patterns: `*.test.ts`, `*.test.tsx`, `*.spec.ts`, `*.spec.tsx`
   - Python test patterns: `test_*.py`, `*_test.py`
   - Test directories: `tests/`, `test/`, `__tests__/`, `e2e/`, `smoke/`, `integration/`
   - CI workflows: `.github/workflows/*.yml` lines that invoke test runners
   - Record detected runners, directories, and how tests are invoked (npm scripts, Makefile targets, raw commands)

   The **testing module** is always added to the project map, even when no tests are detected — in that case it represents an unfilled placeholder.

Store this as the **project map** — it drives the gap analysis.

---

## Step 2: Audit Existing Docs

Check for a documentation directory:

1. Glob for `docs/` at project root
2. Fallback: check `documentation/`, `doc/`
3. If no docs directory exists, create `docs/` and note that all docs are missing — skip to Step 4

If docs exist:

1. List all `.md` files in the docs directory
2. Read each file's first 5-10 lines to extract its heading and purpose
3. Map each doc to its corresponding module/topic:
   - `api-billing.md` → billing module
   - `architecture.md` → system-level
   - `data-model.md` → database/schema
   - `development.md` → setup/operations
   - `testing.md` → testing module (first-class category — always expected)
4. If `docs/test-readiness/` exists, list its `.md` files separately. Tag them as **authoritative test source** — they are produced by the `test-readiness` plugin and are not candidates for editing by `/research-docs`. Specifically watch for:
   - `test-system.md` — the test blueprint (primary source for `docs/testing.md`)
   - `test-readiness-plan.md` — roadmap and open work
   - `test-inventory.md` — code-area classification
   - `test-migration.md` — existing-test buckets
5. For each doc, run the staleness check from `references/doc-refresh-recipe.md` Part 1 (Staleness Detection). The recipe defines exactly which reference types to extract (file paths, endpoints, symbols, scripts, env vars), how to verify each, and the special case for `docs/testing.md` vs `docs/test-readiness/test-system.md` mtime. Mark each doc **current** or **stale** based on the recipe's output.

---

## Step 3: Gap Analysis

Compare the project map (Step 1) against the docs inventory (Step 2).

Categorize each module/topic:

- **Current** — has a doc, references are valid
- **Stale** — has a doc, but contains outdated references
- **Missing** — module exists in code but has no corresponding doc

`testing` is a **mandatory** topic — every project's doc set is expected to include `docs/testing.md` regardless of whether tests currently exist:
- If `docs/testing.md` is missing → mark as **missing** (always, even in a greenfield repo with no tests)
- If `docs/testing.md` exists and `docs/test-readiness/test-system.md` exists with a newer mtime → mark as **stale**
- The doc will be generated by Step 5's testing.md flow even when the project has no tests yet (in that case it is a placeholder stub)

If `{% args %}` was provided, filter to only the specified module/topic.

### Step 3a: Cross-Cutting Concerns Checklist

Structural gap analysis (above) only catches what shows up as a directory, route, or schema file. Some domains cut across many modules and are easy to miss that way — a newcomer reading the code module-by-module wouldn't necessarily recognize them without someone pointing them out. Check for exactly these seven categories, no others:

1. **business-domain/state-model** — the core entities and their lifecycle (status fields, state machines, transition rules)
2. **authorization/access-control** — who can do what (middleware, decorators, role/permission checks)
3. **error-handling conventions** — how failures are represented and propagated (error classes, error codes, response shapes)
4. **sensitive-data handling** — PII, financial data, or other data requiring special handling (redaction, encryption-at-rest, access logging)
5. **secrets/credential rotation** — how secrets are stored, injected, and rotated
6. **logging/tracing/observability wiring** — structured logging, tracing SDKs, error reporting integrations
7. **internal/third-party service dependencies** — external services the code talks to that aren't obvious from public docs alone

For each category, **verify it is materially present before proposing it** — read the actual relevant config or module and confirm real content exists to write about (e.g. an authz middleware/decorator for access-control, a dedicated error class hierarchy for error-handling, a logging SDK init for observability wiring). This is not a blind checklist dump: never propose a category with no real content to write. A category with no material presence in the codebase (e.g. no sensitive-data handling in a project that doesn't touch PII) is simply skipped — do not list it, do not stub it out.

Categories that pass verification become **concern candidates**, each with a suggested doc topic and a one-line note on what was found (e.g. "authorization/access-control — `requireAuth` middleware + role checks in `src/middleware/auth.ts`").

Present the audit summary:

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
DOCS AUDIT
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

docs/ directory: {exists (N files) | created (empty)}

CURRENT:
  ✓ {filename} — {what it covers}

STALE:
  ⚠ {filename} — {what's outdated and why}

MISSING:
  ✗ {suggested filename} — {module/topic} has {N endpoints / N models / etc.}, no doc

CONCERNS:
  ✗ {suggested filename} — {concern category} verified present ({what was found}), no doc

TEST-READINESS:
  ◆ docs/test-readiness/{filename} — {role} (read-only; source for docs/testing.md)

Proceed? (Generate missing + update stale / Pick specific / Skip)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```

`CONCERNS:` is a distinct block from `MISSING:` — `MISSING:` lists structural modules/topics with no doc (Step 3); `CONCERNS:` lists verified-present cross-cutting concerns with no doc (Step 3a). Both flow into the same `Proceed?` gate and are generated the same way in Step 5 once approved. Omit the `CONCERNS:` block entirely if no concern category verified as materially present.

Omit the TEST-READINESS section if `docs/test-readiness/` does not exist. Files listed there are reported for transparency only — `/research-docs` does not edit them.

Wait for user confirmation before writing any files.

---

## Step 4: Detect Doc Style

Before generating or updating, detect the project's existing doc conventions. If existing docs are present, analyze them:

1. **Naming pattern**: `api-{service}.md`, `{service}-api.md`, `{service}.md`, or `{topic}.md`
2. **Heading structure**: H1 title, H2 sections, H3 subsections — what patterns are used?
3. **Content patterns**: tables for endpoints? ASCII diagrams? Code examples? Inline bash commands?
4. **Level of detail**: service capability level (endpoints, CLI commands, MCP tools) vs function-level (exports, parameters)
5. **Opening format**: quote block? plain paragraph? badge/version line?

If no existing docs, use this default structure:

```markdown
# {Module Name}

> {One-line description of what this module does}

## Overview

{2-3 sentences on the module's role in the system}

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | /api/... | ... |

## Key Files

| File | Purpose |
|------|---------|
| src/... | ... |

## Data Models

{Key models/types this module owns or uses}
```

---

## Step 5: Generate Missing Docs

For each missing doc the user approved:

1. Read the module's source code:
   - Route/handler files → extract endpoints, methods, parameters
   - Model/schema files → extract types, fields, relationships
   - Entry point → understand module structure and exports
   - Test files → understand expected behavior
2. Generate the doc following the detected style from Step 4
3. Write the file to `docs/{detected-naming-pattern}.md`
4. Report what was created

For `docs/testing.md` specifically, use this structure (sections may be marked TODO when the project is greenfield):

```markdown
# Testing

> {One-line description of the project's testing approach}

## Layers

| Layer | Framework | Location | How to run | Speed budget |
|-------|-----------|----------|------------|--------------|
| Unit | {e.g., Vitest} | {e.g., src/**/*.test.ts} | {e.g., npm test} | {e.g., <50ms p95} |
| Integration | ... | ... | ... | ... |
| Smoke | ... | ... | ... | ... |
| E2E | ... | ... | ... | ... |

## Running tests

{Project commands — `bun test`, `npm test`, `go test ./...`, `pytest`, etc. Include any setup steps (test database, fixtures, env vars).}

## Conventions

{Naming, file location, fixture strategy, what to mock vs use real, how to add a new test.}

## CI gates

{Which tests run on PR, which on merge, which on deploy. Reference `.github/workflows/*` files.}

## Canary mode (if applicable)

{TEST_TARGET_URL contract; which tests run against a deployed env. Omit this section if the project doesn't have a canary suite.}

## References

- docs/test-readiness/test-system.md — full blueprint (if present)
- docs/test-readiness/test-readiness-plan.md — roadmap and open work (if present)
```

### Special case: `docs/testing.md`

This sub-flow always runs when `testing.md` is missing — there is no skip path. Pick exactly one of the three generation paths below based on what was detected.

**Path A — Authoritative source available.** `docs/test-readiness/test-system.md` exists. Digest it:

1. Read `docs/test-readiness/test-system.md` in full
2. Read `docs/test-readiness/test-readiness-plan.md` if it exists, to learn current state vs target
3. Extract into `docs/testing.md`:
   - Test layers in active use (which of unit / integration / smoke / E2E)
   - Framework per layer
   - Local-substitute strategy for external dependencies (docker, testcontainers, in-memory, recorded fixtures)
   - Speed budget per layer (p95 and hard cap if specified)
   - Canary contract (`TEST_TARGET_URL` mode), if defined
   - CI shape and repo-config requirements
4. Keep the digest concise (~150 lines max). Use the testing.md template from Step 4
5. Add a `## References` section that links back to `docs/test-readiness/test-system.md` and `docs/test-readiness/test-readiness-plan.md` for full detail
6. **Measured-values guard.** Observed figures in `test-readiness-plan.md` — current coverage %, test counts, timings, CI baselines — are linked to, never copied into `testing.md` (see the "Measured values" rule in `references/doc-refresh-recipe.md`). Policy still gets digested: speed budgets and coverage targets (e.g. a `fail_under` threshold, named with the config file that owns it) belong in the digest; the current figure does not — point to the plan or the latest CI run instead.

**Path B — Tests exist but no test-readiness blueprint.** No `docs/test-readiness/test-system.md`, but Step 1 detected runner configs and/or test files. Infer from observed state:

1. Frameworks observed (runner configs found in Step 1)
2. Test directories and naming patterns observed
3. How to run tests — extract from `package.json` scripts, `Makefile` targets, CI workflow command lines
4. Layer guess based on directory names (`unit/`, `integration/`, `e2e/`, `smoke/`) — if no explicit split, default to a single "unit + integration" row and mark smoke/E2E as TODO
5. Mark the doc as **inferred** with a note at the top: `> This document was inferred from observed test infrastructure. Run \`/test-design\` to produce an authoritative blueprint.`

**Path C — No tests at all.** Step 1 detected no runner configs and no test files. Generate a placeholder stub:

1. Suggest a stack-appropriate default framework based on the project manifest:
   - `package.json` (TypeScript/JS) → Vitest (or Jest if older patterns are present elsewhere)
   - `pyproject.toml` or `requirements.txt` → pytest
   - `go.mod` → built-in `go test`
   - `Cargo.toml` → built-in `cargo test`
2. Populate the layers table with `TODO` markers for unit / integration / smoke / E2E
3. Suggest a recommended directory layout for the detected stack
4. Add a prominent footer:
   ```
   ## Next steps

   This project has no tests yet. To plan a testing strategy, install the `test-readiness` plugin and run:

   1. `/test-inventory` — classify every code area and prescribe the canonical test layer
   2. `/test-design` — produce the authoritative test blueprint
   3. `/test-roadmap` — synthesize a phased plan
   ```

In all three paths, write the file to `docs/testing.md` (not under `docs/test-readiness/` — that subdirectory is owned by the test-readiness plugin).

---

## Step 6: Update Stale Docs

For each stale doc the user approved, follow the procedure in `references/doc-refresh-recipe.md` Part 2 (Section Rewrite). The recipe defines:

- How to map each broken reference back to a heading/section
- When to update vs remove vs replace vs delete a section
- What to preserve unconditionally (heading hierarchy, manual prose, diagrams, examples)
- The special case for `docs/testing.md` re-digest when only the test-system.md mtime check fired
- How to report per-doc changes

Use the `Edit` tool for focused section-level changes; only fall back to `Write` for the `docs/testing.md` re-digest case.

---

## Step 6.5: Quality Pass

Run this pass against every doc drafted in Step 5 or updated in Step 6 — not against docs left untouched by this run. This is a distinct concern from the staleness checks in `references/doc-refresh-recipe.md`: staleness catches a *broken* reference; this pass catches content that is technically accurate today but structurally doomed to drift, or too vague to verify at all.

Three checks, run in order:

### 6.5a: Canonical-Source Duplication

Scan the doc for an enumeration whose single source of truth lives elsewhere in the repo — the doc has effectively forked a copy of it. Shapes to look for:

- A route/endpoint table that duplicates an OpenAPI/API spec file
- A DB entity/migration list that duplicates the `migrations/` directory
- An env-var table that duplicates `.env.example`
- A codegen'd identifier list (generated types, generated clients) that duplicates its codegen source

For each candidate, locate the canonical source in the repo (`Glob`/`Grep` for the spec file, migrations directory, `.env.example`, or codegen source). **If no canonical source is locatable, skip the flag — it isn't actionable.** If found, propose replacing the enumeration with a short pointer to the canonical source, keeping only the content the canonical source doesn't carry (gotchas, non-obvious wiring, why-not-what).

```
⚠ docs/api-billing.md — "API Endpoints" table (18 rows) duplicates openapi/billing.yaml
  Proposed: replace table with a pointer to openapi/billing.yaml + keep the
  2 gotcha notes (idempotency-key header requirement, webhook retry backoff)
  that aren't in the spec.
```

### 6.5b: Literal/Prose Mismatch

Scan the doc for a concrete literal value — a cron expression, pool size, timeout, percentage, count — that also has a prose paraphrase elsewhere in the *same* doc, and check whether the two agree. **The flag must cite the specific line/location of both the literal and the mismatched prose.**

```
⚠ docs/architecture.md:42 — states pool size `max: 10`
  docs/architecture.md:58 — prose says "the pool scales up to 25 connections
  under load"
  These don't agree — confirm which is current before either is trusted.
```

### 6.5c: Mechanism-Honesty

Scan the doc for a convention described only as a principle — "services validate input at the boundary," "all jobs are idempotent" — with no concrete mechanism named: the specific annotation, helper function, CLI command, or config key that actually implements it. Flag these explicitly as **low-confidence** — the doc may be accurate, but there's nothing in it a reader could verify or reuse.

```
◇ docs/development.md — "Handlers validate input at the boundary" (low-confidence)
  No named mechanism — no schema helper, decorator, or middleware referenced.
  Confirm the actual validation path (e.g. a `validateBody()` helper, a Zod
  schema import) and name it, or drop the claim.
```

### 6.5d: Measured Values

Apply the "Measured values" rule from `references/doc-refresh-recipe.md`. Scan the doc for an **observed** value — current coverage %, test counts, timings, CI baselines, or a run id / PR number cited as a baseline — that was read off a run rather than configured. Configured policy values named with their owning file (e.g. `fail_under = 51` in `pyproject.toml`) are fine; `docs/test-readiness/**`, `planning/**` and explicitly dated snapshots are exempt. **The flag must cite `file:line` of the observed value** and propose the pointer replacement (the config file, or "latest CI run"), like 6.5b.

```
⚠ TESTING.md:14 — states "CI baseline 51.82% (CI run 12345 on PR #52)"
  Observed value goes stale on the next commit — proposed pointer replacement:
  "enforced against `fail_under = 51` in `pyproject.toml`; current figure is in the latest CI run"
```

### Presenting flags

These are **proposals for user confirmation — never automatic rewrites.** Present all hits from 6.5a-6.5d together, grouped by doc:

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
QUALITY PASS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

docs/api-billing.md:
  ⚠ "API Endpoints" table duplicates openapi/billing.yaml — proposed pointer replacement

docs/architecture.md:
  ⚠ line 42 vs line 58 — pool size literal (10) vs prose paraphrase (25) disagree

docs/development.md:
  ◇ "Handlers validate input at the boundary" — no named mechanism (low-confidence)

Proceed? (Apply proposed fixes / Pick specific / Skip)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```

Wait for user confirmation before applying any `Edit`. A skipped or declined flag is left as-is — do not silently apply it anyway.

---

## Step 6.6: Size Governance

Run this pass against every doc **updated in Step 6** — not docs drafted fresh in Step 5, and not docs left untouched by this run. Run it after Step 6.5's proposed fixes have been applied or declined, so the line count reflects the doc's actual final state for this run, not an intermediate one.

**Scope:** this rule applies only to `docs/*.md`. Skills and commands under `plugins/shipwright/` (`*.md` command/skill files) are a different document type — agent-facing instructions, not a reference doc describing a system — and must never be pulled into this step's split-vs-pointer decision, regardless of their line count.

**Thresholds:** soft target **150 lines**, hard threshold **200 lines**, for a single generated doc. The goal is a doc that can be fully read when consulted, not a doc that keeps growing forever.

Count the doc's current line count (`wc -l` or equivalent) after Step 6.5.

**Under 200 lines: this step is a no-op.** The doc behaves exactly as before this step existed — no split proposal, no prompt, nothing further to do. This is the common case and requires no output beyond noting the doc is fine.

**Over 200 lines: decide between pointer-conversion and split.** Before proposing a topic-based split, check whether the doc primarily documents an HTTP API — routes, params, request/response shapes — that has a corresponding generated OpenAPI spec in the repo (`Glob`/`Grep` for the spec file, same discovery approach as Step 6.5a's canonical-source lookup). This produces three branches:

1. **Spec-backed, and the spec's routes already carry adequate descriptions** (each route/operation in the spec has a non-empty `summary`/`description` covering what the doc's own tables would otherwise enumerate) → propose the **pointer-conversion pattern** instead of a split: trim the doc to a short pointer to the spec, keeping only the prose the spec can't carry (the auth model, field semantics not expressible in OpenAPI, cross-cutting gotchas). This is the pattern DOA-4 applied to `docs/agent-api.md` and `docs/agent-api-ops.md` — both trimmed below the 150-line soft target by dropping endpoint/param/response tables now covered by the enriched `admin/openapi.json`, keeping only the auth model and field-semantics prose the spec doesn't carry.
2. **Spec-backed, but the spec isn't enriched** (routes exist but lack descriptions worth pointing to) → fall back to the split below, and add a note to the proposal that enriching the spec's route descriptions is a prerequisite for pointer-conversion on a future pass.
3. **No spec exists** → behavior is unchanged: propose the split below.

**Pointer-conversion proposal** (branch 1) — present and wait for confirmation before applying anything:

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
SIZE GOVERNANCE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

docs/agent-api.md is now 227 lines (hard threshold: 200)
This doc documents the admin CRUD API, and admin/openapi.json already
carries adequate descriptions for every route.

Proposed pointer-conversion (DOA-4 pattern):
  Trim docs/agent-api.md to a pointer to admin/openapi.json, keeping only:
    - the three-path auth model (spec doesn't carry auth semantics)
    - field semantics not expressible in OpenAPI (e.g. allowlist
      fail-open/additive contrast, slackId auto-resolve)
  Drop:
    - the endpoint/param/response tables (fully covered by the spec)

Proceed? (Apply pointer-conversion / Split instead / Skip)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```

**Split proposal — never automatic** (branches 2 and 3): Identify which `##`/`###` sections would move to one or more new sub-topic doc(s), grouped by topic (e.g. all sections about one sub-area move together). For each proposed new doc, propose a filename following the naming pattern detected in Step 4 (`{topic}.md`, `{service}-api.md`, etc. — whatever this project's existing convention is). Present the proposal and wait for confirmation before creating anything:

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
SIZE GOVERNANCE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

docs/architecture.md is now 238 lines (hard threshold: 200)

Proposed split:
  Keep in docs/architecture.md:
    ## Overview
    ## System Diagram
    ## Core Modules

  Move to docs/architecture-deployment.md (new):
    ## Deployment Topology
    ## Scaling Notes
    ## Infra Dependencies

docs/architecture.md would keep a pointer to the new doc under its own
"## Deployment" heading.

Proceed? (Create split / Skip)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```

- **If pointer-conversion confirmed:** trim the doc via `Edit` to the pointer plus the retained prose, per the proposal.
- **If split confirmed:** create the new sub-topic doc(s) via `Write` (moving the identified sections' content verbatim, or lightly re-headed to stand alone), then trim the original doc via `Edit` to keep only the remaining sections plus a short pointer to the new doc(s).
- **If declined or skipped:** leave the doc as-is, oversized. It is not retried automatically on a later run — it will surface again next time this doc is updated and re-checked by this step.

---

## Step 7: Update {% context_file %} Reference

After generating or updating docs, check if `{% context_file %}` has a reference or docs section (look for patterns like `@docs/`, `docs/`, or a "Reference" heading).

If it does:
- Add entries for any newly created docs, following the existing format
- Example: `- **docs/api-accounts.md** — accounts service API reference`

If it doesn't:
- Skip this step — don't create a reference section that doesn't already exist

---

## Step 8: Summary

Present a final summary of all changes:

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
DOCS UPDATED
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Created:
  + docs/api-accounts.md (accounts service — 16 endpoints)
  + docs/api-gateway.md (API gateway routes)

Updated:
  ~ docs/api-cal.md (removed stale CalendarSync references, added new BookingType endpoints)

{% context_file %}:
  + Added docs/api-accounts.md reference
  + Added docs/api-gateway.md reference

No action needed:
  ✓ docs/architecture.md
  ✓ docs/api-billing.md
  ✓ docs/api-time.md
  ✓ docs/data-model.md
  ✓ docs/development.md
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```
