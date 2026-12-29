# Agent Admin API — Agent Resources

> Coding half. The platform half is the vendored snapshot [`docs/platform/agent-api-resources.md`](./platform/agent-api-resources.md), sourced from `app-vitals/agent`.

Per-agent resource endpoints for the [Agent Admin API](./platform/agent-api.md): phase methodology, the work-queue snapshot, and dev-task adherence reports (the coding extension's routes; the platform's per-agent resources live in the vendored [`agent-api-resources.md`](./platform/agent-api-resources.md)). See [`docs/platform/agent-api.md`](./platform/agent-api.md) for core agent CRUD, authentication, environment variables, and runtime config, and [`docs/platform/agent-api-ops.md`](./platform/agent-api-ops.md) for cron jobs and cron runs.

Base path: `/agents` (same resource as the core API — these are additional routes under it).

---

## Phase Methodology

Per-phase subagent-type overrides control which subagent type handles each pipeline phase (prd, plan-session, review, patch, deploy, dev-task) for a given agent. By default, each phase uses its global default methodology; setting an override causes that phase to use a custom subagent type instead. A value is `subagent_type` or, for the `review` phase, `subagent_type@model` with model `haiku`, `sonnet` or `opus`. In the admin console's Phase Methodology card, a rejected save re-renders the agent page with the rejection message and leaves the stored value unchanged.

### List phase-methodology overrides

```
GET /agents/:id/phase-methodology
```

Returns `{ phaseMethodology: AgentPhaseMethodology[] }` — an array of only the phases with explicit overrides. Each row carries `rowSource` (`template` or `custom`) and `enabled`; a row with `enabled: false` is a tombstone (a removed template row that reconciles must not re-add), which this list includes and `GET /agents/:id/config` omits. Phases not in this list are using their default methodology. To see all six phases with defaults filled in, use `GET /agents/:id/config` instead, which returns the full `phaseMethodology` map.

### Set a phase's subagent-type override

```
PUT /agents/:id/phase-methodology/{phase}
```

Upserts the `subagentType` override for one pipeline phase. The row becomes `custom` and enabled, so a template reconcile never overwrites it (a differing template value is reported as a conflict). `phase` must be one of `prd`, `plan-session`, `review`, `patch`, `deploy`, or `dev-task`.

Body: `{ subagentType: string | null }`. When `subagentType` is `null`, the override is cleared and the phase falls back to its default methodology.

### Remove a phase's override

```
DELETE /agents/:id/phase-methodology/{phase}
```

A template-sourced row is tombstoned (`enabled: false`, `rowSource: custom`) so reconciles keep it removed; a custom row is deleted. Returns `204`, or `404` when the agent has no row for the phase.

For the `review` phase only, `subagentType` may be a comma-separated list of up to 5 subagent types (e.g. `"a,b"`). Each entry is `subagent_type` or `subagent_type@model` (model: `haiku`, `sonnet` or `opus`; a single entry may carry a suffix too, e.g. `"a@haiku"`). Entries are trimmed and stored as `type@model` with no spaces. Duplicates are detected by subagent type ignoring model: identical entries collapse (first occurrence wins), and the same type with different models is rejected. A multi-value list or an `@model` suffix on any other phase, an unknown model, an empty entry, or more than 5 entries returns `400` with `{ error }`. Single values and `null` behave as before. At dispatch, a reviewer runs on its entry's `model` when the entry carries one (an explicit `haiku` is honored); otherwise on the linked task's model, raised to `sonnet` when it is `haiku`; otherwise `sonnet`. `GET /agents/:id/config` still returns `phaseMethodology` values as strings (the normalized comma-joined list for `review`). Multi-reviewer behavior is owned by the `/shipwright:review` caller: reviewers run in parallel, findings are merged and de-duplicated (policy thresholds apply after the merge), and a fixed built-in `shipwright:finding-verifier` pass drops findings it cannot substantiate. The verifier is not configurable through `phaseMethodology`. See [review contract](../plugins/shipwright/references/methodology-contracts/review.md).

**Per-run override.** `/shipwright:review` accepts an optional `--reviewers <list>` argument (before or after the PR target), e.g. `/shipwright:review org/repo#123 --reviewers example-security-review@sonnet,example-arch-review@opus`. It uses the same grammar and normalization as the `review` `subagentType` above (1-5 `subagent_type[@haiku|sonnet|opus]` entries) but invalid input prints an error and stops before any GitHub or task-store query or claim. **Precedence:** when the flag is present it fully replaces `phaseMethodology.review` for that run (one entry takes the single-reviewer path, several take the multi-reviewer path); other config fields such as `minConfidence` and `maxFindings` are still read. Without the flag the admin config applies unchanged. The loop orchestrator never passes the flag.

Returns `200` with `{ phaseMethodology: AgentPhaseMethodology }` containing the upserted row.

---

## Work queue snapshot

One row per agent, holding the agent's most recently pushed ranked view of its pending work (tasks/PRs across pipeline phases). There is no history — each push overwrites the prior snapshot.

### Push snapshot

```
POST /agents/:id/work-queue
```

Body:

| Field | Required | Description |
|-------|----------|-------------|
| `computedAt` | yes | ISO timestamp when the agent computed this ranking |
| `items` | yes | Array of ranked work items. Each entry: `{ type: "task" \| "pr", id: string, title?: string, phase: "dev-task" \| "plan" \| "command" \| "review" \| "patch" \| "merge", age: string, repo?: string, priority?: "low" \| "medium" \| "high", effectivePriority?: "low" \| "medium" \| "high" }` (`age` is an ISO timestamp; `repo` is the task's `org/repo`, sent for task items that have one — PR items encode their repo in the id; `priority` is the declared priority and `effectivePriority` the one the agent ranked by, after low-priority aging — older agents send neither or only `priority`) |

Upserts the single row for this `agentId`, overwriting any prior snapshot. Returns `200` with:

```json
{
  "snapshot": {
    "id": "string",
    "agentId": "string",
    "computedAt": "ISO timestamp",
    "items": [{ "type": "task|pr", "id": "string", "title": "string (optional)", "phase": "dev-task|plan|command|review|patch|merge", "age": "ISO timestamp", "repo": "org/repo (optional, task items)", "priority": "low|medium|high (optional)", "effectivePriority": "low|medium|high (optional)" }],
    "createdAt": "ISO timestamp"
  }
}
```

### Get snapshot

```
GET /agents/:id/work-queue
```

Returns `200` with the latest pushed snapshot in the same `{ snapshot: { id, agentId, computedAt, items, createdAt } }` format, or `404` if the agent has never pushed one.

Both Upcoming tables show each item's `priority` (`medium` when absent). The merged fleet-wide view orders rows by `effectivePriority` (falling back to `priority`, then `medium`), then oldest first; it does not apply the aging rule itself.

The merged fleet-wide Queue & Activity view uses an item's `repo` (or, for PRs, the repo in its id) to annotate each row with the loop-enabled agents whose `repos[]` include it. A task row from a snapshot that reported no `repo` (an older agent) shows no eligible agents.

---

## Dev-task adherence

```
GET /agents/all/cron-runs/adherence
GET /agents/:id/adherence
```

Admin-only, except `?itemRuns=all` without `itemId` (per-run rows for every run in the window, read by the metrics CSV export), which also accepts a platform key (`platform.read` or `platform.ops`). Scores each task-bearing run of a phase command against its required-steps table (`plugins/shipwright/references/required-steps/{dev-task,patch,review,merge}.json`) and reports per-step adherence overall, per context fingerprint and per `commandVariant`. Each series also reports cost and an `effort` block: mean turns, mean duration (`completedAt - startedAt`, ms) and mean first-turn context tokens, each as `{n, missing, mean}` (runs lacking a value are excluded and counted in `missing`; arm series exclude mixed-arm tasks). The report also carries `abVerdict` next to `byCommandVariant`: per-metric default-vs-alternate verdicts (`insufficient-data` below 20 runs per arm or when a relative metric's default mean is 0, else `regression`, `improvement` or `no-regression-detected-within-MDE`) with the minimum detectable effect at 80% power; method and constants are in `admin/src/coding/ab-verdict.ts`. For `dev-task` and `review` the report also carries a `gate` section aggregating the gate events the task-store recorded (task events for dev-task, PR events for review): `counts` of `pass` / `miss` / `exempt` / `unrecorded` (no gate event, or the fetch failed; never counted as pass), `missRate` = miss / (pass + miss) (null with no denominator; exempt and unrecorded excluded), the same per phase (`byPhase`) and per agent (`byAgent`, by the cron run's agentId), and a separate `verifier` block (`ran` = the run dispatched `shipwright:finding-verifier`, `notRan`, `multiReviewerRuns` = runs with more than one reviewer dispatch) that never changes pass or miss. For `review` the report also carries a `postedComments` block (review-only, adherence-platform 3.4): one row per run, scored from the review pass recorded in the task store (`GET /prs/:id/review-passes`, no GitHub request). `comment.status` is `ran` when a pass was recorded with a verdict by every configured reviewer and each posted finding carries a comment id; gaps are reported in `flags[]` (`verdict`, `reviewers`, `commentId`). The verdict-line wording, the `Reviewers:` roster block and the `Risk:` line exist only in the posted body and are reported as unmeasured. A `summary` counts posted and adherent runs and flags per check; runs with no recorded review pass are reported as not posted with comment checks unmeasured. The required dispatch types themselves live only in `plugins/shipwright/references/required-steps/*.json`. `itemId` (a task id or PR record id) limits the report to that item and adds `itemRuns`, oldest first: one row per run across dev-task, review and patch unless `command` is given; only runs sharing a session id merge into one row, and a step proven by the task or PR record as a whole reads `unmeasured` on an item with several rows. The optional `command` query parameter (`dev-task` default, `patch`, `review`, or `merge`) selects the phase; `merge` scores the `shipwright-merge` cron against merge.json, every step self-reported via `[step-ran:N]` closing-message lines; `from`/`to` bound `startedAt`. Response shape, per-command guardrail fields and caveats are in the operation descriptions of [`admin/src/coding/openapi.coding.json`](../admin/src/coding/openapi.coding.json) (implementation: `admin/src/coding/adherence.ts`).
