---
name: test-inventory
description: Phase 1 — inventory the codebase and prescribe the test layer (unit/integration/smoke/E2E) for every meaningful unit of code, ranked by criticality.
argument-hint: "[path]"
---

# test-inventory skill

## Purpose

Build the **inventory** — the source-of-truth ledger of what should be tested in this repo, at which layer, with what priority.

## When invoked

By the `/test-inventory` command. The repo path arrives as `{% args %}` (defaults to `.`).

## Process

### Step 0 — load the decisions registry

See `references/decisions-registry.md` for the shared decisions-registry pattern this
mirrors — the generic entry schema, ownership, and consumption contract that
`{% config_dir %}/test-readiness-decisions.md` is one concrete instance of.

1. Resolve the decisions file in the target repo root: `.shipwright/test-readiness-decisions.yml` first, else the deprecated `{% config_dir %}/test-readiness-decisions.md` (print: "Deprecated: `{% config_dir %}/test-readiness-decisions.md` is read as a fallback. Move it to `.shipwright/test-readiness-decisions.yml`."). When both exist the new file wins. There is no plugin default.
2. **If it does not exist**, treat this as "no decisions configured" — the same graceful
   no-op `duplication-scan` uses for a missing `.shipwright/suppressions.yml`
   (see `duplication-scan/SKILL.md`'s Step 1). Print: "No test-readiness-decisions.md found —
   no decisions configured." and continue to Step 1 with an empty decisions list. This is
   expected on a repo that hasn't recorded any resolved ambiguous items yet — it is not an
   error.
3. **If it exists**, load it with `bun "{% plugin_root %}/scripts/principles.ts" --decisions --legacy-dir "{% config_dir %}" <repo-root>`.
   It prints `{ source, path, notices, decisions, skipped }`; print each `notices` entry and each
   `skipped` entry. For `.shipwright/test-readiness-decisions.yml` the entries are the
   `decisions:` list (`name`, `item`, `decision`, `rationale`, `revisit`; shape:
   `references/principles-pattern.md`, "Decisions YAML shape"); a non-zero exit on that file (not
   YAML, or no `decisions:` list) means print its stderr and continue with an empty decisions list. For the legacy markdown file the
   loader parses each `###` entry; if it exits non-zero or returns no entries for a markdown file
   that has some, parse its entries the same generic, defensive way
   `duplication-scan`'s Step 1 parses its suppressions: read each `###` entry for
   its **Item**, **Decision**, **Rationale**, and **Revisit** fields where present, but do not
   hardcode assumptions about the registry's exact heading/field layout beyond those four
   fields — skip any entry you can't confidently interpret rather than failing the whole load.
4. Build an in-memory decisions list: one entry per parsed record, holding at least its item
   description, decision, and revisit condition (if any).
5. Print the count of loaded entries, e.g. "Loaded 1 decision from test-readiness-decisions.md."

This decisions list is consulted during classification (Step 3) — a file whose ambiguous-item
fingerprint matches a registry entry recorded as "coverage satisfied indirectly" (or any
similarly-worded acceptance of non-canonical coverage) is classified at the layer the registry
entry actually resolved to, instead of falling through to the rubric's mechanical default,
unless the entry's revisit condition has been met (in which case treat it as if no matching
entry exists and classify normally).

### Step 1 — detect the stack

Read these signals to determine language and frameworks:
- `package.json`, `tsconfig.json`, `bun.lock`, `pnpm-lock.yaml` → JS/TS
- `pyproject.toml`, `requirements.txt`, `setup.py` → Python
- `go.mod` → Go
- `Gemfile` → Ruby
- `Cargo.toml` → Rust
- `pom.xml`, `build.gradle` → JVM

Record stack profile (language, package manager, primary framework if obvious — e.g., Hono, Express, FastAPI, Rails).

**{% context_file %} layer-declaration convention:** also check the target repo's root `{% context_file %}` for a section declaring its concrete layer structure (e.g. "handler → service → data", or whatever naming that repo uses — `architecture_layering` in `references/principles.yml` is explicit that the layering principle concerns the *relationship* between layers, not literal names, and each repo's own `{% context_file %}` should declare its concrete layer names). This mirrors the existing "## Testing" section pattern: `skills/review/SKILL.md` extracts a repo's {% context_file %} Testing section into `testReadinessContext` for `code-reviewer.md`'s test-readiness rule to consume, falling back to the universal baseline in `references/principles.yml` when no such section exists. Apply the same fallback here — if the repo's {% context_file %} declares a layer structure, use its concrete names when classifying and reporting; if it doesn't, fall back to the generic handler/service/data naming from `code-classifier.md`/`layer-criteria.md`. Like the Testing section, a {% context_file %} layer-structure declaration is kept accurate as the repo evolves via the existing docs-refresher (`agents/docs-refresher.md`, invoked from `{% cmd shipwright:dev-task %}` Step 8.5) and `research-docs` mechanisms — no new tooling is required; it is simply another doc surface those mechanisms already watch.

**{% context_file %} deploy-model declaration:** also check the target repo's root `{% context_file %}` for a section declaring its deploy model with `## Deploy model` and one of three allowed values: `staged` (the repo has a deploy-staging environment and follows the canary-execution contract), `direct` (the repo deploys directly to production with no staging environment), or `none` (the repo has no automation deploy model yet, or canary eligibility is not applicable). If the repo's {% context_file %} declares a deploy model, use that value when evaluating canary eligibility in Step 5; if it doesn't, treat it as NOT staged (default). Like the layer-structure declaration, this uses the same read-with-fallback mechanism — check the target repo's root {% context_file %} first, and when the section is absent, fall back to a safe default (treat as not staged, i.e., `direct` or `none`).

**{% context_file %} drift-check opt-in:** record no inventory row, finding or ambiguous item for a missing fixture refresh or drift check unless the target repo's root `{% context_file %}` has a `## Recorded-fixture drift check` section with the value `enabled`. Without it, the absence is not a gap. See `{% plugin_root %}/skills/repo-config/SKILL.md`.

### Step 2 — discover code surfaces

Use Glob + Grep to enumerate code areas. Source dirs vary; default to common conventions (`src/`, `app/`, `lib/`, `internal/`, language-specific). Exclude vendored deps, generated code, and existing test files.

For each meaningful file (or group of related files):
1. Read enough to understand purpose. **Do not read every file in full** — sample for classification signal. A function name + its first 20 lines is usually enough.
2. Apply the classifier rubric in `{% plugin_root %}/assets/rubrics/code-classifier.md`.
3. Assign a category and a prescribed layer using `{% plugin_root %}/assets/rubrics/layer-criteria.md`.

### Step 3 — deduplicate against the canonical-layer rule

A functional unit appears **exactly once** in the inventory at its canonical (lowest sufficient) layer. The hierarchy:

1. **Unit** — pure logic. Default canonical layer for any deterministic, side-effect-free function.
2. **Integration** — only when a boundary cannot be simulated by a unit test (real DB query, real file I/O, real internal RPC).
3. **Smoke** — only the HTTP/wire contract for a route. Never business logic re-assertion.
4. **E2E** — only multi-step state across services. Never a single boundary or single rule.

If a functional unit could be tested at multiple layers, list it once at the lowest-sufficient layer. Higher-layer test responsibilities are **delta-only** (what the lower layer cannot prove).

**Registry check before applying the mechanical default.** Before assigning a file the
hierarchy's mechanical default layer (e.g. "pure logic -> unit"), check the file against the
decisions list loaded in Step 0. If a registry entry's **Item** matches this file (same
judgment-based comparison used for any other fingerprint match in this pipeline — read both
descriptions and decide whether they describe the same file/ambiguous item) and its
**Decision** records that coverage is satisfied indirectly at a different layer (e.g. "accept
indirect e2e coverage" instead of adding a unit file), classify the file at that
registry-recorded layer instead of the rubric's mechanical default. Annotate the row's entry
in the generated inventory with `(per test-readiness-decisions.md - see '<entry>')`, where
`<entry>` is the matching entry's short `###` heading, so a reader can trace the classification
back to its source decision instead of it looking like a hand-edited row a future full
re-inventory could silently revert. If multiple registry entries could plausibly match the same
file, use the first/most specific match (the entry whose **Item** field most precisely names
this file, not a broad category it happens to fall under) and note in the annotation only the
one entry actually applied. If a matching entry's **Revisit** condition has been met, or the
entry points at a layer/convention that no longer applies to the current codebase (e.g. the
call sites it names have since diverged, or the test layer it names has been removed from the
repo's conventions), do not apply it — classify the file normally per the mechanical default
and note in the row why the registry entry was not applied (its revisit condition was met, or
its recorded layer no longer applies) rather than silently ignoring the stale entry.

### Step 3b — group into features

Once units are classified and deduplicated (Step 3), group them into **features** — a
coarser, separate structure used for a coverage rollup, not a replacement for the per-unit
inventory built above.

**Heuristic inference.** Infer feature boundaries from whichever signal is strongest for the
repo's structure — do not force a single signal:
- **Directory structure** — a top-level (or otherwise clearly-bounded) source directory
  often maps 1:1 to a feature (e.g. `src/billing/`, `app/checkout/`).
- **Route prefix** — HTTP routes sharing a common path prefix (e.g. everything under
  `/api/orders/*`) usually belong to the same feature, even if their handlers live in
  different files.
- **Entry point** — a CLI command, queue consumer, or scheduled job entry point often
  anchors a feature that fans out into several supporting units.

Every code unit discovered in Step 2 must be assigned to **exactly one feature** — no
orphans. If a unit genuinely spans two plausible features (e.g. shared utility code used by
both billing and checkout), assign it to the feature it most directly serves and note the
overlap rather than double-counting it or leaving it unassigned.

**Importance tagging.** Tag each feature with exactly one of four labels:
- `revenue-path` — directly on the path to revenue (checkout, billing, payments)
- `security-path` — auth, authz, secrets handling, PII boundaries
- `core` — primary product functionality outside the above two
- `auxiliary` — internal tooling, admin-only surfaces, low-traffic utilities

Importance is **prioritization-only** — it tells a human which features to shore up first.
It never excludes a feature from the denominator used to compute `feature_coverage_pct`
(defined below). An `auxiliary` feature is exactly as "counted" as a `revenue-path` feature;
importance affects order of attention, not membership in the coverage calculation.

**This is not the same as Step 4's per-unit criticality tier.** A feature's importance label
and a unit's criticality tier (`critical` / `high` / `medium`, assigned in Step 4) are
independent, differently-shaped concepts — one tags a coarse group, the other tags an
individual unit — and must not be conflated or merged into a single field. Feature importance
does not feed, replace, or override Step 4's per-unit criticality ranking, and per Step 4's
own note, neither drives separate CI enforcement thresholds.

**This feature-grouping structure must not reintroduce a maintained per-file criticality to
CI mapping.** The whole point of Step 4's note ("Maintaining a criticality inventory just for
CI enforcement creates mapping decay as the codebase evolves") applies here too, at a
coarser grain: features and their importance labels are a coverage-rollup and prioritization
structure only, never a maintained per-file (or per-feature) mapping that any CI gate
consults directly. If a CI threshold is ever introduced, it must stay tier-agnostic, exactly
as Step 4 already prescribes for criticality.

**Ambiguous groupings.** When a unit's feature assignment is genuinely unclear, this is not a
new mechanism — reuse the skill's existing pattern exactly: list it in the "Ambiguous items"
section using the identical wording already used for classifier-confidence flags
("classifier was not confident"; see Sampling tips and the template's Ambiguous items
section). A reviewer confirms the grouping the same way they confirm an uncertain
category/layer classification.

**Required layer.** Each feature's "required layer" in the Features table is the *highest*
layer among its member units' prescribed layers, per the canonical-layer hierarchy from
Step 3, ascending from unit (lowest) to integration to smoke to E2E (highest). E.g. a
feature whose member units are prescribed unit, unit, and E2E has a required layer of E2E —
the feature as a whole isn't provably covered until its highest-layer member is.

**`feature_coverage_pct`.** Compute this value during the SKILL run as:

```
feature_coverage_pct = covered_features / total_features x 100
```

A feature counts as "covered" once every member unit in the per-unit inventory has at least
one test at its prescribed layer (per Phase 3's findings, or per the pre-existing test suite
if already known at inventory time). There is **no exclusion category of any kind** — every
feature identified in this step is included in `total_features` regardless of its importance
label, size, or anything else. Nothing is excluded from either numerator-eligibility or the
denominator based on importance.

### Step 4 — rank by criticality

Three tiers:
- **`critical`** — revenue path, data-loss risk, security boundary, top-5 user journey
- **`high`** — user-visible feature, internal API used by multiple services
- **`medium`** — internal-only utilities, low-traffic admin paths

The agent-readiness-checklist's "top 5–10 user flows" framing seeds the `critical` tier.

**Note:** criticality drives *prioritization* (write critical tests first in the roadmap) — not separate CI enforcement thresholds. Phase 2 prescribes a single coverage floor that applies to all tiers; the CI gate does not need to be tier-aware. Maintaining a criticality inventory just for CI enforcement creates mapping decay as the codebase evolves.

### Step 4b — living classification process

The inventory decays as soon as new code ships. Prescribe a lightweight process to keep it current:

- **New files at PR time:** the Closing Checklist in each published issue (see `repo-config/SKILL.md`) should include a step: "classify any new files added in this PR against the inventory rubric and update the criticality map." This is the hook point, not a separate bot.
- **Tier promotion signals:** a feature is promoted to a higher tier when one or more of these signals fires: feature flag removed, traffic ramp to ≥10% of users, milestone marked "general availability," explicitly flagged by an engineer. Include this trigger list in the `test-readiness-plan.md` open risks section so it's visible after publish.
- **Out-of-band re-inventory:** if major architectural change occurs (new service boundary, new top-level user journey), re-run `/test-inventory` from scratch. Minor changes (new helper, new admin route) are handled by the PR-time classification hook.

### Step 5 — tag canary eligibility

Canary-eligibility tagging only applies when `deploy_model == 'staged'` (read from Step 1). If the repo's {% context_file %} declares `deploy_model` as `direct` or `none`, or if the declaration is entirely absent, skip all canary-eligibility tagging for every item in the inventory (no items get `canary-eligible: true`) and emit a visible note into the generated inventory doc's **Notes** section with one of these messages:
- If `deploy_model` is undeclared: "deploy_model undeclared — canary eligibility skipped; declare ## Deploy model in {% context_file %} to enable."
- If declared as `direct`: "deploy_model: direct — canary eligibility not applicable (no staging environment)."
- If declared as `none`: "deploy_model: none — canary eligibility not applicable (no deploy automation)."

When `deploy_model == 'staged'`, proceed with the existing canary-eligibility rules: a test is canary-eligible iff **all** of:
- Layer ∈ {smoke, E2E}
- Criticality ∈ {critical, high}
- Read-only OR self-cleaning (per `canary-execution` skill)

### Step 6 — write the artifact

Load the template at `{% plugin_root %}/assets/templates/test-inventory.md.tmpl` and fill it in, including the Features section — populate `{{FEATURES_ROWS}}` with one row per feature from Step 3b (feature name, member units, required layer, importance, covered y/n) and `{{FEATURE_COVERAGE_PCT}}` with the computed value. Write to `docs/test-readiness/test-inventory.md` in the target repo. Create the directory if missing.

## Run metrics

Every run is recorded through the shared cron-run recorder, and the numbers live in the run
record, never in the artifact (see "System-cron contract" in
[docs/task-store.md](../../../../docs/task-store.md)). `{% cmd shipwright:test-readiness %}` owns the
single run record for the repo and merges this phase's metrics into it; this skill reports
them in its final output as a `metrics` object, for example:

```json
{ "rows_added": 0, "rows_removed": 0, "rows_reverified": 0, "features": 0, "feature_coverage_pct": 100 }
```

That covers the inventory rows added, removed and re-verified against the prior artifact, and the feature / coverage figures. The artifact keeps only detail (inventory rows).

- Never write a refresh log, a "refreshed on" note, a delta or top-up paragraph, an "N rows
  added, N removed, N re-verified" line (or any equivalent count line), or a "preserved for
  continuity" prior-cycle section into the `docs/test-readiness/` artifact. Git history holds
  the prior versions, and the run record holds the counts.
- The artifact header is a single "Generated by `/test-inventory` against `org/repo`" line — no dates,
  commit stamps or worktree names, so an unchanged artifact stays byte-stable and opens no docs
  PR (only a material change does; see `{% cmd shipwright:test-readiness %}`).

---

## Sampling tips for large repos

- Cap reads at ~150 files. For repos larger than that, sample by directory and report the sampling strategy in the artifact.
- Prefer breadth over depth — better to classify 100 modules approximately than 10 modules precisely.
- Surface uncertainty explicitly: classifications you weren't sure about belong in an "Ambiguous" section so a human can correct them.

## Next step

Once the inventory is reviewed, run `{% cmd shipwright:test-design %}` to produce the greenfield blueprint that will satisfy this inventory.

## Notes

- Read-only. This skill never modifies source code or existing tests.
- If `docs/test-readiness/test-inventory.md` already exists, it is refreshed and the existing artifact is overwritten — review and commit before re-running if you want to preserve it.

## Failure modes to avoid

- **Don't list "module X needs tests" without specifying layer.** Layer is the whole point of the inventory.
- **Don't duplicate functionality across layers.** If you'd test the same property at unit and integration, the unit layer wins. Note the integration layer's responsibility as the *delta only* (the boundary itself).
- **Don't promise canary eligibility for destructive tests.** Anything that creates state without explicit teardown is not canary-eligible.
- **Don't read test files for inventory.** This phase is about what the code *needs*, not what tests exist. Phase 3 reads the tests.
