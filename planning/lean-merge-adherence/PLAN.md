# Plan: lean-merge-adherence

Home repo: app-vitals/shipwright. No spec file; scope came from the planning request (Dan, 2026-12-22).

## Pass 1 — 2026-12-22 — scope from request

### Design

**Merge (A/B).** Ship a lean `merge-lean` skill next to the untouched `merge`. The loop picks the alternate per dispatch via `SHIPWRIGHT_LOOP_MERGE_ALT_COMMAND` / `SHIPWRIGHT_LOOP_MERGE_ALT_SHARE` (`resolvePhaseCommand` in `agent/src/coding/loop-orchestrator.ts`; the alternate must be `/shipwright:<name>` backed by a `skills/<name>/SKILL.md` in the generated plugin). `merge-lean` is a short spine; heavy sections move to `references/merge/*.md` (1b bundle gate, 2a/2b approval and checks, 3a/3b claim and squash merge, 4 post-merge CI watch). Author the skill and references in `plugin-src/shipwright/skills/merge-lean/SKILL.md` and `plugin-src/shipwright/references/merge/*.md`, then run `bun run generate:plugin` to regenerate `plugins/shipwright/` and commit both trees (CI's drift gate rejects stale output). Both arms are scored against one new `required-steps/merge.json`, which lives only under `plugins/shipwright/references/required-steps/`, so the comparison is fair. Precedent: `review-lean` promoted to `review` in #6239.

**Adherence scoring.** Add `merge` to `AdherenceCommand` / `ADHERENCE_COMMANDS` and a scorer lane in the (renamed) adherence module, following the `patch` / `review` lanes. Merge steps are proven by task-store PR records or `[step-ran:N]` closing-message lines (the self-reported proof kind used by `review.json`). The command lists are hardcoded in several places and all gain `merge`: the `z.enum(["dev-task", "review", "patch"])` schemas in `admin/src/coding/agents-api-coding.ts` (lines ~459, 541, 630, 700, 721, 884), `metrics/src/schemas.ts:142`, the command loop in `metrics/src/providers/task-store-provider.ts:641`, `COMMANDS` in `mcp-server/src/tools/adherence-tools.ts:26`, and `SUMMARY_COMMANDS` in the adherence module (currently `admin/src/coding/dev-task-adherence.ts:3215`). `SUMMARY_COMMANDS` is the default command set for summary (:3285), trend (:3412) and the unfiltered loops (:3881, :3930), so without it merge scoring never appears in those reads and the dashboard merge row renders empty with no error. The dashboard also hardcodes `ADHERENCE_COMMANDS` in `metrics/src/dashboard/app.js:1060`, so merge rows only render once it gains `merge` (pinned by `metrics/src/dashboard/app.unit.test.js`, `metrics/src/dashboard/dashboard-page.unit.test.ts`, and `metrics/e2e/dashboard.e2e.ts`, which are updated with it). In `agent/src/coding/closing-message-recorder.ts`, add `merge` to `RECORDED_PHASES` (line 21) and parse `stepsRan` for merge as well as patch (the `run.phase === "patch"` branch near :72); otherwise merge `[step-ran:N]` proof reads `unmeasured`. The read side needs the same change: `storedStepsRan` in the adherence module (currently `admin/src/coding/dev-task-adherence.ts:1273`, `adherence.ts` after the rename) only reads the closing event's `stepsRan` when `command === "patch"`, so extend that branch to `merge` or merge steps stay `unmeasured` even after the recorder change.

**Rename.** The adherence module is partly generic already (`adherence-access-policy.ts`, `adherence-skipped-rows.ts`, `adherence-facts-double.ts`, `AdherenceCommand`, routes). Rename `admin/src/coding/dev-task-adherence*.ts` (module, reasons, ~25 test files) to `adherence*`, and `DevTaskAdherenceService` / `DevTaskAdherenceReport` to `Adherence*` (check for name collisions with existing `Adherence*` exports first). Update imports and the outside users: `metrics/src/lib/admin-metrics-client.ts` (+ integration test), `plugins/shipwright/test/stated-reasons.content.test.ts`, `agent/src/coding/pr-task-link.integration.test.ts`, `admin/openapi.json`, `admin/src/coding/openapi.coding.json`, and `docs/` pages other than `docs/platform/`. `docs/platform/` is a generated snapshot that only `chore/platform-release` may change (`.github/workflows/platform-docs-guard.yml`), so 1.1 leaves it alone; the stale `DevTaskAdherenceReport` / `dev-task-adherence.ts` reference at `docs/platform/agent-api-ops.md:66` is left for the platform release to refresh (flag it as a follow-up in the platform repo). Historical `planning/` files are left as written. No behavior change; HTTP routes and response shapes stay identical.

**Out of scope:** trimming other skills, a reference/script link-integrity CI check, a non-loop skill usage view, a recurring-skip rollup.

### Tasks

| Task | Depends on | HITL |
|------|-----------|------|
| lean-merge-adherence-1.1 refactor: rename adherence modules | — | |
| lean-merge-adherence-2.1 feat: score merge in command adherence | 1.1 | |
| lean-merge-adherence-2.2 feat: add merge-lean skill | 2.1 | |
| lean-merge-adherence-3.1 chore: enable merge-lean A/B share | 2.2 | ⚠ HITL |
| lean-merge-adherence-3.2 refactor: promote merge-lean to merge | 3.1 | ⚠ HITL |

```
[START]
  └─ 1.1 rename
        └─ 2.1 score merge
              └─ 2.2 merge-lean skill
                    └─ 3.1 enable A/B (HITL)
                          └─ 3.2 promote (HITL, held for abVerdict)
```

### Breaking Change Safety

- 1.1: moves files and renames exported symbols. Every consumer is listed above; all are updated in the same PR except the generated `docs/platform/` snapshot (refreshed by `chore/platform-release`; it is documentation only, so no runtime break), so there is no intermediate broken state. Safe to deploy standalone: yes.
- 2.1: additive (new command value in the admin/metrics/mcp-server enums and the recorder's `RECORDED_PHASES`, new JSON file). Safe standalone: yes.
- 2.2: additive (new skill dir under `plugin-src/`, plus regenerated `plugins/` output). The default `merge` is untouched. Safe standalone: yes.
- 3.2: removes the old `merge` and the alternate; depends on 3.1 and a human go/no-go from `abVerdict`.

### Decision Log (interactive)

- Variant approach: Dan chose option 1, A/B via a separate `merge-lean` skill.
