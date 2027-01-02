---
name: duplication-fix
description: "Read a repo's ready_to_propose duplication patterns from the task store and queue each as routed tasks (auto, review, or plan): one task for a small fix, a strangler-fig chain for a large one. Requires --repo org/repo and a prior /duplication-scan. Flags: --dry-run (preview tasks without queueing them), --pattern {fingerprint} (queue one specific candidate only)."
argument-hint: "--repo org/repo [--dry-run] [--pattern fingerprint]"
---

# Duplication Fix

Read one repo's `ready_to_propose` patterns from the task store's `PatrolFinding`
ledger (written by `duplication-scan`) and queue focused, human-reviewable tasks for
them. A small or mechanical fix becomes **one task** whose PR adds the shared helper and
moves every caller. A large or risky one becomes a task chain: a strangler-fig
migration broken into small, separate PR-sized tasks — never a single sweeping diff.
Findings are never turned into direct PRs; they always become task-store tasks. Each
is routed one of three ways (auto, review or plan — Step 7), following the routing
contract in `docs/task-store.md` ("Finding routing").

This is the `duplication-scan` counterpart that mirrors `entropy-fix`'s
relationship to `entropy-scan` — same dedup mechanism, same task-store fields, same
queue-only contract. The two patrols remain fully decoupled (see Constraints).

**Prerequisites:** Run `/duplication-scan --repo org/repo` first so the repo has
`ready_to_propose` findings in the store.

> **Task store setup:** This skill pushes findings to the Shipwright task store. If
> `SHIPWRIGHT_TASK_STORE_URL` or `SHIPWRIGHT_TASK_STORE_TOKEN` is missing, invoke
> `{% cmd shipwright:task-store %}` for setup instructions.

## Patrol contract

- **Goal:** `duplication-patrol`: each rule has one home.
- **Scan:** `duplication-scan`. Changes no code.
- **Fix:** `duplication-fix` queues routed tasks.
- **Ratchet metric:** None.
- **Readiness check:** e.g. `patrol-coverage`, `no-stale-duplication-pattern`.
- **Pattern flow:** optional and last: when the proposal is exact, the final PR adds the pattern to `.shipwright/patterns/` with an empty baseline, after the violations are gone.
- **Suppressions:** Step 3 skips accepted debt listed in `.shipwright/suppressions.yml`.

---

## Setup: Parse Arguments

`--repo org/repo` is **required**. If it is missing or not in `org/repo` form, print
this usage error and stop without reading or writing anything:

```
--repo is required.
Usage: {% cmd shipwright:duplication-fix %} --repo org/repo [--dry-run] [--pattern fingerprint]
```

Derive `repo-slug` from it: the last path segment, lowercased — e.g.
`app-vitals/shipwright` → `shipwright`. It is used in task ids (Step 8).

Flags:

- `--dry-run` — print what tasks would be queued without querying the task store for
  dedup or writing any tasks (the run is not recorded either)
- `--pattern {fingerprint}` — queue only the candidate whose fingerprint matches
  (full or unambiguous prefix)

> **Note:** Queueing is the only mode. There is no PR mode and no `--queue` flag —
> every run queues tasks. `--dry-run` shows a preview and stops without touching the
> task store.

---

## Step 1: Load ready_to_propose Findings From the Store

1. Fetch the repo's promoted patterns from the `PatrolFinding` ledger. Follow
   `nextCursor` until it is `null` — never proceed with a partial page:
   ```bash
   curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
     "$SHIPWRIGHT_TASK_STORE_URL/patrol-findings?cronId=duplication-patrol&repo={url-encoded-repo}&status=ready_to_propose&limit=200" | jq .
   ```
2. If there are none, print:
   ```
   No ready_to_propose duplication patterns for {repo}. Nothing to queue.
   Run /duplication-scan --repo {repo} again in future weeks to let more candidates stabilize.
   ```
   Record the run (Step 10) with `outcome: no_op` and stop.

---

## Step 2: Filter to `ready_to_propose` Entries Only

1. Every finding returned by Step 1 is, by construction, already
   `status: ready_to_propose` — `duplication-scan` only sets that status once the
   promotion gate is met, and `tracking` findings are never fetched. Do not
   re-derive or re-check `occurrence_count`/`consecutive_stable_runs` thresholds here.
2. If `--pattern` was passed, filter to only the finding whose `fingerprint`
   matches. If none matches, print: "No ready_to_propose entry with fingerprint
   `{pattern}`. Nothing to queue." and stop. If the prefix matches more than one
   finding — fingerprints are truncated hashes, so prefix collisions are possible —
   print all matching fingerprints and stop, asking the caller to disambiguate:
   ```
   Ambiguous --pattern `{pattern}` matches {N} entries:
     {fingerprint-1} — {pattern description}
     {fingerprint-2} — {pattern description}
     ...
   Re-run with a longer prefix to disambiguate.
   ```
3. For each remaining finding, extract from `detail` and the row: fingerprint,
   `description`, `files` (occurrence list, `file:line — note`), `proposed_shape`,
   `firstSeen`/`lastSeen`, and `history`.

---

## Step 3: Cross-Check Suppressions (Once More Before Queueing)

Even though `duplication-scan` already checks the suppressions before promoting a
candidate to `ready_to_propose` (its Step 7), `.shipwright/suppressions.yml` can change
between when the finding was promoted and when this skill runs — a human may have
reviewed a prior `duplication-fix` PR and added a new accepted-debt entry since.
Never trust the stored promotion decision as still current; re-check live.

See `references/suppressions-schema.md` for the file schema and
`references/decisions-registry.md` for the shared registry pattern.

1. Check for `.shipwright/suppressions.yml` in the project root. This is the only
   registry path: never read or write a decisions file under `{% config_dir %}/`, and
   never read a `docs/` decisions file.
2. **If it does not exist**, treat this as "no suppressions configured" — the same
   graceful no-op `duplication-scan` uses. Print: "No .shipwright/suppressions.yml
   found — no suppressions configured." and continue to Step 4 with an empty
   suppression list. This is expected and not an error.
3. **If it exists**, validate and load it the same way `duplication-scan`'s Step 1
   does (`bun "{% plugin_root %}/scripts/suppressions.ts" .shipwright/suppressions.yml`,
   then keep only `rule: duplication` entries with their `match.pattern`, `reason`
   and `expires`). On an invalid file, print the error and continue with an empty list.
4. For each `ready_to_propose` entry from Step 2, compare its pattern description
   against every suppression entry's `match.pattern` and `reason`. If a suppression
   clearly matches:
   - If the entry is expired (`accepted_risk` past its `expires` day, UTC) or its
     `reason` states a revisit condition that has been met, the candidate is no
     longer suppressed — continue queueing it normally.
   - Otherwise, **skip this candidate**. A suppressed candidate
     queues no task at all, neither a fix task nor any migration task, and is
     never passed to the builder. Print:
     `Skipping {fingerprint} — accepted as debt per .shipwright/suppressions.yml ("{pattern name}")`.
5. This is a judgment-based match, not exact string equality — read both
   descriptions and decide whether they describe the same duplication, the same
   comparison style Step 3 of `duplication-scan` uses when surveying.
6. For each entry that survives the suppressions check above, also run it
   through the pre-filing verification checklist —
   `references/pre-filing-verification.md` (relative to the plugin root) — before it
   proceeds any further. The suppressions check above only re-verifies suppression
   status; it says nothing about whether the occurrence list itself is still
   accurate, since the finding is a snapshot that may already be stale by the time
   this skill runs. Treat `references/pre-filing-verification.md` as canonical for
   how to apply the checklist. Per its four checks:
   - For each occurrence (`file:line`) in the candidate's occurrence list, verify
     the file/line still exists and the duplication pattern is still actually
     present there (Checklist Items 1–2). If every occurrence has been resolved or
     no longer matches the described pattern, drop the candidate entirely — do not
     queue a task for it. Print: `Skipping {fingerprint} — stale, no remaining
     occurrences match the described pattern`. If only some occurrences are stale,
     drop those from the occurrence list and proceed with the remaining ones (the
     Step 6 inputs and Step 8 tasks are built from the surviving occurrences only).
   - Route candidates whose occurrences can't be confirmed by a literal check to
     review rather than assuming they're safe to drop (Checklist Item 3) — this feeds
     into the route choice in Step 7 (review).
   - Checklist Item 4 (task ID / branch collisions) is satisfied by this skill's
     own Step 5 dedup check; no separate action is needed here beyond noting the
     overlap.
   A candidate with a partly filed chain (Step 5) is never dropped as stale: its
   remaining steps still have to be queued, even when its call sites are migrated.
   This runs once, here in Step 3, so both the `--dry-run` preview (Step 4) and the
   real queue path (Step 5 onward) operate on the same already-verified candidate
   set.

---

## Step 4: Dry-Run Output (if --dry-run)

If `--dry-run` was passed, do not query or write the task store. Draft the inputs
(Step 6), route them (Step 7), run the builder (Step 8, without `--existing`), print this preview
and stop. The open-task cap is applied only on a real run:

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
DUPLICATION FIX — DRY RUN
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Would queue {T} tasks for {N} patterns:

  1. duplication-{fp8}-{repo-slug}-{YYYY-Www}  [route: {auto|review|plan}]
     Pattern: {pattern description}
     Occurrences: {count} sites across {list of unique file paths}
     Canonical shape: {one-line summary of proposed canonical shape}
     Size: {small|large}
     Pattern file: {.shipwright/patterns/{pattern-id}.yml, added last | none}
     Tasks: fix   (large: build -> coexist-1..{K} -> eliminate; plan route: plan)

  2. ...

No tasks written to task store.
Re-run without --dry-run to queue tasks.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```

---

## Step 5: Dedup Check Against the Task Store

This mirrors `entropy-fix`'s dedup mechanism (its Step 6q.1) exactly — same
queries, same filters, no new task-store schema or fields.

The `repo` value is the `--repo` argument (e.g. `app-vitals/shipwright`), used both
to scope the dedup queries below and, unchanged, as the task JSON's `repo` field in
Step 8. `repo-slug` was derived in Setup.

Run (URL-encode the repo, e.g. `app-vitals%2Fshipwright`). `GET /tasks`
defaults to `limit=50` and truncates silently unless the caller raises it — pass an
explicit high `limit=1000`. Chains are long-lived and a chain's remaining tasks may sit
behind a blocked, `pr_open` or `approved` one, so one query lists all five active
statuses and narrows to this skill's task ids with `idPrefix`, and a second lists the
finished ones, which show how far each chain got:
```bash
curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/tasks?status=pending,in_progress,blocked,pr_open,approved&idPrefix=duplication-&repo={url-encoded-repo}&limit=1000" \
  > /tmp/duplication-active-{unix-timestamp}.json
curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/tasks?status=merged,done,deployed,released,cancelled&idPrefix=duplication-&repo={url-encoded-repo}&limit=1000" \
  > /tmp/duplication-finished-{unix-timestamp}.json
```

The `&repo=` filter scopes dedup to tasks for the repo currently being scanned —
without it, a pattern active for one repo would incorrectly block or interfere with
dedup for a different repo.

**Pagination guard — do not silently proceed with a partial result set.** `limit=1000`
covers the common case, but a repo can still have more than 1000 such tasks. After each call, check the response's `nextCursor`: if it is `null`, the page is complete. If it is a string,
the first `limit=1000` page did not cover every active task — re-run the same query with
`&cursor=<nextCursor>` (the opaque string from the previous response; never parse or build one)
and merge the `.tasks` arrays, repeating until `nextCursor` is `null`. Only treat the dedup
query as complete once every page has been fetched this way; never build the "already active"
set (below) from a page that fails this check.

Save each further page beside its query's file (`...-{unix-timestamp}-2.json`, and so on). Then
merge every page of both queries into one array, unedited:
```bash
jq -s '[.[].tasks[]]' /tmp/duplication-active-{unix-timestamp}*.json \
  /tmp/duplication-finished-{unix-timestamp}*.json > /tmp/duplication-existing-{unix-timestamp}.json
```

Every task in it already has this skill's id format, so no
local `source` or title filtering is needed. Ids are
`duplication-{fp8}-{repo-slug}-{YYYY-Www}-{step}`, where `fp8` is the first 8 characters of
the fingerprint, so a chain's tasks start with `duplication-{fp8}-{repo-slug}-`.

Do not drop candidates here: pass every surviving candidate to the builder with that file as
`--existing` (Step 8), and it decides:

- **Partly filed chain** (no Fix, Eliminate, Plan or Exempt task yet, filed tasks not all cancelled):
  the open-task cap held the rest. It builds only the missing steps, from the plan recorded on
  the `Chain input:` line of the filed descriptions, not from your draft; it stays large even
  if you draft it as small. A chain that has a `pattern` step is continued as
  `pattern -> build -> coexist-1..N -> eliminate` (or `pattern -> plan`).
- **Already active** (an open task of the chain, or an open task whose `description` names the
  full fingerprint): it builds nothing and prints `Skipping {fingerprint} — task already active`.
- **Otherwise:** a new chain.

No new task-store schema is introduced anywhere in this skill — every field on the Step 8
tasks is one the task store already supports for any other task.

---

## Step 6: Draft the Chain Inputs Per Candidate

For each candidate that survives Steps 3 and 5, draft what the builder (Step 8) needs.

1. **Canonical-shape proposal.** Start from the finding's `detail.proposed_shape`
   (written by `duplication-scan`) and firm it up into a concrete
   interface/implementation sketch: what the single shared implementation looks like,
   where it should live (an existing shared module/service if one already fits, or a
   clearly-named new one), and its call signature.
2. **Size.** Always set `size`.
   - `small` — a small or mechanical fix that one reviewer can check in one PR: every
     call site changes the same way, no behaviour has to be decided, and no
     deployment or service boundary is crossed. Set `helper` to the name and home of
     the shared helper (e.g. `retryWithBackoff in src/lib/retry.ts`), and list every
     non-canonical call site in `coexist`.
   - `large` — anything large or risky: too much to review in one PR, copies whose
     behaviour differs, or risky code (authorization, money, stored data) where each
     step should be revertable on its own. The `plan` route is always `large`.
3. **Pattern (optional).** Pass `detail.proposed_pattern` only when it matches the
   duplication exactly: its detector flags every copy and nothing else. A rule that
   keys on a name alone is not exact — a copy under another name passes and unrelated
   code with that name fails. Otherwise pass `null`; a missing pattern does not change
   the route. Re-check a proposal you keep with the real loader, and pass `null` if it
   is invalid:
   ```bash
   bun "{% plugin_root %}/scripts/validate-proposed-pattern.ts" {proposal.json}
   ```
   If its `id` is already used by a file in `.shipwright/patterns/` or by another
   candidate in this run, change it to `{id}-{fp8}`.
4. **Strangler-fig execution plan** (large only). Break the migration into small,
   separate PR-sized steps — never one sweeping diff that touches every call site at
   once. The phases, in order:
   - **Build.** Land the canonical implementation in isolation — new code only, no
     call sites changed yet. This PR is low-risk because nothing depends on it yet.
   - **Coexist.** Migrate call sites **one call site (or a small batch of
     near-identical ones) per PR**: point those occurrences at the canonical
     implementation while the old implementation(s) elsewhere stay in place. Migrated
     and not-yet-migrated call sites must keep passing the same tests throughout, so
     the migration is interruptible and revertable at every step. List only the
     non-canonical sites in `coexist`.
   - **Eliminate.** Remove the old implementation(s).

---

### Judged fields (patrol task standard)

Every task follows `references/patrol-task-standard.md` (relative to the plugin root). The builder
scores `complexity` and `model`, writes the acceptance criteria with their test decision and drafts
default `Verdict:` / `Evidence:` / `Risk:` lines and recommendations. Pass what you read, so the
defaults are not what gets filed:

- `evidence`: what you read, with file:line, and what it showed, including the callers of every copy
  to be removed, indirect ones included.
- `risk`: what can go wrong if this is changed, and if it is left.
- `recommendation`: for a review or plan candidate, `<what> because <why>`.
- `patternRules`: the repo pattern rules that apply to the files, worded as the standard says.
- `verdict`: `real debt` (default), `false alarm` or `rule weakness`. A `false alarm` or
  `rule weakness` needs `evidence` and becomes one `exempt` task, blocked for a person and never
  `auto`, that proposes the `rule: duplication` entry. For a weak rule, set `proposedChange` to the
  change to make to the rule.

---

## Step 7: Route Each Finding (auto / review / plan)

Every finding is routed one of three ways, per the finding-routing contract in
`docs/task-store.md` ("Finding routing"). There is no numeric backstop beyond the
heuristic below — no rigid file-count or line-count threshold alone forces a route,
beyond the "~5 call sites" guidance stated explicitly here. Judge each candidate on
its own facts, at runtime, using the same reading-comparison approach
`duplication-scan` uses to compare shapes.

A small fix is a single-PR task. A large chain spans several PRs, one single-PR task
each, so the deciding question there is whether the strangler-fig tasks can be written
up front: **if they can, auto or review; if they cannot, plan.**

- **auto** — the canonical shape is clear: a single shape with **existing precedent
  elsewhere in the codebase** (it mirrors a pattern the codebase already uses
  successfully) and occurrences confirmed. Every task is `kind: dev`,
  `status: pending`, `hitl: false`. A missing `proposed_pattern` does not prevent auto.
- **review** — a human must answer first: **multiple plausible canonical shapes** where
  reasonable engineers could disagree, occurrences that could not be confirmed by a
  literal check (pre-filing verification, Checklist Item 3), or a call-site list the
  executor should not touch without a go-ahead. Put the specific question in
  `question`. Only the first task (fix or build) is created `status: blocked` with
  `blockedReason` starting `needs-review:` and `reasonCode` `needs_review`; any others are pending and held by the
  dependency edges. Because a cancelled dependency counts as satisfied, rejecting a
  chain means cancelling every task in the chain, and the reason says so. Never
  `hitl: true`; a human unblocks via `POST /tasks/{id}/unblock` and agents then execute.
- **plan** — the strangler-fig tasks cannot be written up front: beyond roughly five
  call sites, crossing service or repo boundaries (e.g. `plugins/shipwright/` and
  `agent/`, where a shared abstraction needs a dependency or publishing surface that
  does not exist yet), or otherwise needing architectural sequencing. It is one
  `kind: prd` task, whose description is a draft problem statement plus the finding and
  its strangler-fig plan (blocked for review when `question` is set because the shape
  is unclear). A human runs it through `{% cmd shipwright:prd %}` or
  `{% cmd shipwright:plan-session %}`, which produces the agent-executable PR tasks;
  the autonomous plan phase skips it because it is human-run.
- "~5 call sites" is a heuristic for judgment to weigh, not a hard cutoff (4 sites
  across two services can be **plan**; 6 sites of a mechanical rename can be **auto**).
  No default lean either way.

---

## Step 8: Build the Tasks

Do not hand-assemble task JSON. Write the routed candidates to
`/tmp/duplication-input-{unix-timestamp}.json`:

```json
{
  "repo": "<the --repo value>",
  "candidates": [
    {
      "fingerprint": "{fingerprint}",
      "description": "{pattern description}",
      "files": ["{file_path}:{line_range} — {brief note}"],
      "proposedShape": "{firmed-up canonical shape}",
      "proposedPattern": { "...": "detail.proposed_pattern, or null" },
      "route": "auto | review | plan",
      "size": "small | large",
      "helper": "{small only: name and home of the shared helper}",
      "question": null,
      "verdict": "real debt | false alarm | rule weakness",
      "evidence": "{what was read, with file:line, what it showed, and the callers}",
      "risk": "{what can go wrong if changed, and if left}",
      "recommendation": "{review or plan only: what} because {why}",
      "patternRules": ["{repo pattern rule that applies}"],
      "build": "{what the Build PR contains and where it lives}",
      "coexist": [["{file_path}:{line_range}"]],
      "firstSeen": "{firstSeen}",
      "lastSeen": "{lastSeen}"
    }
  ]
}
```

Then run the builder with the Step 5 tasks, which prints the task array:

```bash
bun "{% plugin_root %}/scripts/duplication-tasks.ts" /tmp/duplication-input-{unix-timestamp}.json \
  --existing /tmp/duplication-existing-{unix-timestamp}.json \
  > /tmp/duplication-tasks-{unix-timestamp}.json
```

It emits, per candidate:

| Candidate | Tasks |
|---|---|
| small | one `fix` task |
| large | `build -> coexist-1..N -> eliminate` |
| large, plan route | one `plan` task |
| `false alarm` or `rule weakness` | one `exempt` task |

Each task's `dependencies` is the previous task's id, so a chain runs serially. Each
has its own branch, because a dependency on the same branch is already satisfied at
`pr_open`.

- **Fix task:** names the helper and every call site; its PR adds the helper with
  tests, moves every caller and removes the old copies.
- **Pattern (when `proposedPattern` is passed):** the final PR (Fix or Eliminate; on
  the plan route, the last task the plan produces) writes
  `.shipwright/patterns/{pattern-id}.yml` after all violations are gone. It first runs
  the detector on the code from before any call site moved (for a chain, before the
  first Coexist PR) and confirms it flags every moved call site: a detector that matches
  nothing also gives an empty baseline. Then it runs
  `pattern-check.ts --repo . --init-baseline --no-defaults`, so no baseline is created
  for a plugin default. The baseline is empty (`"entries": []`). If the detector misses
  a call site, the baseline is not empty or the detector also matches unrelated code,
  the PR leaves the pattern out and says why in its body.

Common fields on every task:

```json
{
  "id": "duplication-{fp8}-{repo-slug}-{YYYY-Www}-{step}",
  "title": "Duplication: {pattern description} ({step})",
  "source": "duplication-fix",
  "originKind": "cron",
  "originRef": "duplication-patrol",
  "repo": "<the --repo value>",
  "branch": "fix/{task-id-lowercased}",
  "layer": "Shared",
  "priority": "low",
  "dependencies": ["<previous task id>"],
  "acceptanceCriteria": ["...", "Test decision: ..."],
  "complexity": 3,
  "model": "haiku | sonnet | opus",
  "description": "<step instructions + occurrence list + canonical shape + chain>"
}
```

Plus the route fields:

```jsonc
// auto, and every follower of a blocked first task
{ "kind": "dev", "status": "pending", "hitl": false }
// review: the first task only
{ "kind": "dev", "status": "blocked", "hitl": false, "blockedReason": "needs-review: <the question>", "reasonCode": "needs_review" }
// the -plan task only
{ "kind": "prd", "status": "pending", "hitl": true }
```

`{YYYY-Www}` is the ISO week (builder-computed); `{repo-slug}` keeps ids per repo.

---

## Step 9: Write and Append

1. **Apply the open-task cap.** The cron has a max-open-tasks number per repo; the shared script
   writes the tasks that fit the free slots, in order, never one before its dependency:
   ```bash
   bun "{% plugin_root %}/scripts/patrol-task-cap.ts" --cron duplication-patrol --repo {org/repo} \
     --tasks /tmp/duplication-tasks-{unix-timestamp}.json \
     --out /tmp/duplication-selected-{unix-timestamp}.json
   ```
   The report on stdout has `filed`, `held`, `incomplete`, `existing` (ids already in the store), `heldCount`,
   `summary` and, when the cap could not be read, `error`. Print `summary` in this run's output.
   `incomplete` lists tasks not filed because they lack a field of the standard, named in `missing`;
   a later run builds them again. If
   `filed` is empty, skip the POST. On a non-zero exit, print stderr, file nothing and stop.
   A chain may be filed only in part; a later run continues it (Step 5).
2. Append the selected tasks:
   ```bash
   curl -sf -X POST \
     -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
     -H "Content-Type: application/json" \
     "$SHIPWRIGHT_TASK_STORE_URL/tasks/bulk" \
     --data-binary @/tmp/duplication-selected-{unix-timestamp}.json | jq .
   ```
   One call takes at most 500 tasks; split a larger array between chains, never inside one.
3. Delete the temp files after appending.

---

## Step 10: Record the Run and Print Summary

Record exactly one run with the recorder (not under `--dry-run`). Write a result file
`{ "outcome": "ok" | "no_op", "metrics": { "auto": N, "review": N, "plan": N, "skipped": N, "suppressed": N, "capped": N, "incomplete": N } }`
(`no_op` when nothing was queued, held or incomplete) and post it:

```bash
bun {% plugin_root %}/scripts/cron-run-recorder.ts record \
  --cron duplication-patrol --repo {org/repo} --commit {HEAD sha} \
  --result /tmp/duplication-fix-result-{ts}.json
```

The `auto`, `review` and `plan` metrics count the three routes separately; they, like
`skipped` and `suppressed`, count patterns, not tasks (a pattern counts when a task of it was
filed). `capped` is the cap script's `heldCount`, in tasks,
and `incomplete` the length of its `incomplete` list. A candidate's route is the
`Route:` line of its task descriptions. Then print:

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
DUPLICATION FIX — QUEUED — {org/repo}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  QUEUED     {T} tasks for {N} patterns   ({A} auto, {R} review, {P} plan)
  SKIPPED    {N} candidates (already active)
  SUPPRESSED {N} candidates (accepted as debt per .shipwright/suppressions.yml)
  HELD BACK  {N} tasks (open-task cap)

{The cap script's `summary` line}

Queued:
  duplication-{fp8}-{repo-slug}-{YYYY-Www} — {pattern description}  [route: {auto|review|plan}]
  ...

{If any skipped:}
Skipped (already active):
  {fingerprint} — task already in queue or in progress

{If any suppressed:}
Suppressed (accepted as debt):
  {fingerprint} — {suppressions.yml entry pattern}

Auto tasks run through the normal dev loop; review ones wait for a human to unblock
the first task; plan tasks wait for a human to run {% cmd shipwright:prd %} or {% cmd shipwright:plan-session %}.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```

Stop after printing — this is the sole final output.

---

## Error Handling

- **Builder fails** (Step 8, non-zero exit): it names the candidate and field. Fix the
  input and re-run it; never hand-assemble the tasks instead.
- **Task-store query fails** (dedup in Step 5): log the failure and stop. Do not
  queue tasks without a dedup pass, or you risk duplicate tasks for the same
  pattern.
- **Bulk append fails** (`/tasks/bulk` non-2xx): log the response body and stop. Do
  not retry blindly; re-running the skill is idempotent because the dedup check
  will skip already-queued patterns.
- **No ready_to_propose candidates**: handled in Step 1 — print the "nothing to
  queue" message, record a `no_op` run and stop.
- **Findings query fails** (Step 1): log the failure and stop; record the run with
  `outcome: failed` if the recorder is reachable.

---

## Constraints (Do Not Violate)

- **One task chain per pattern** — never bundle patterns: each `ready_to_propose`
  entry gets its own chain (a small fix is a chain of one task).
- **Queue only, no PR creation** — this skill never opens PRs and never leaves the
  base branch. It only writes tasks to the task store; the actual fix lands later
  via the normal dev loop (auto/review) or a human-run `{% cmd shipwright:prd %}` (plan).
- **No code changes made directly by this skill.** It drafts a proposal and a plan
  in the task descriptions; it does not add the pattern file or implement any part of
  the migration itself.
- **No new task-store schema.** Every field on the Step 8 tasks is a field the task
  store already supports for any other task — `id`, `title`, `source`, `repo`,
  `branch`, `layer`, `priority`, `kind`, `status`, `blockedReason`, `hitl`,
  `dependencies`, `acceptanceCriteria`, `description`, `originKind`, `originRef`.
- **Cross-check .shipwright/suppressions.yml live, every run** — never trust that a
  `ready_to_propose` finding is still un-suppressed; a human may have
  added a new accepted-debt entry since the finding was promoted (Step 3).
- **This skill does not re-run duplication-scan.** It only reads the findings the
  last scan stored; if they are stale, re-run `/duplication-scan --repo ...`
  separately first — this skill never triggers that itself.
- **No graduation/promotion to entropy-scan.** Entropy patrol (`entropy-scan`/
  `entropy-fix`) and duplication patrol (`duplication-scan`/`duplication-fix`)
  stay fully decoupled by explicit decision — this skill never writes an
  entropy-scan rule, principles.yml entry, or any cross-system reference. If a
  duplication pattern seems worth graduating into a named entropy rule someday,
  that requires a separate, deliberate decision outside this skill's scope.
- **No cascade** — only queue what is in the store's current `ready_to_propose`
  findings. Do not re-scan during a run.
- **`hitl` only on the plan task** (this skill has no credential route) — under
  review, the first task is blocked `needs-review:` (`reasonCode` `needs_review`).
- **Findings are not edited here** — a queued task only means a fix is scheduled.
  `duplication-scan` owns finding status; this skill never rewrites it.
- **`--repo org/repo` is required**; no agent-local state is read or written.
