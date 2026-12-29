---
name: duplication-scan
description: "Discover emerging duplicate/similar code patterns in one repo via judgment-driven comparison and track them across runs in the task store. Writes docs/patrols/duplication.md (docs PR only on material change). Requires --repo org/repo. Report only — no code changes. Flags: --summary (skip the docs file), --dry-run (full scan, write nothing)."
argument-hint: "--repo org/repo [--summary] [--dry-run]"
---

# Duplication Scan

Survey the codebase for **emerging, unnamed** duplicate or near-duplicate logic —
the same responsibility implemented independently in two or more places — weight
candidates by how actively their files are being edited, and track them across
multiple weekly runs in the task store's `PatrolFinding` ledger before proposing anything. This skill makes
**no code changes** — it reads and reports only.

**Scope note — how this differs from `entropy-scan`:** `entropy-scan` is stateless
and deterministic — it checks a fixed set of *named* rules from `references/principles.yml`,
each with an explicit `**Detection:**` instruction, and every run stands alone.
`duplication-scan` is the opposite shape: there is no named rule to check against.
It relies on judgment — an LLM reading and comparing the *purpose and structure* of
code across files and services — to notice duplication that a deterministic checker
can't name in advance. Because a single pass of judgment-driven comparison is noisy
and prone to one-off false positives, this skill never proposes anything from a
single run: it persists what it finds as `PatrolFinding` rows and only
promotes a candidate once it has recurred, with a stable shape, across multiple runs
(Rule of Three for utilities, a lower 2/1 bar for rule-like responsibilities — see Steps 6-7). Static clone-detection tools (jscpd, SonarQube CPD)
are explicitly not used here — they only catch textual/token clones; this skill's
job is to catch *semantic* duplication that shares no lines at all (e.g. three
independently-written retry-with-backoff implementations).

## Patrol contract

- **Goal:** `duplication-patrol`: each rule has one home.
- **Scan:** `duplication-scan`. Changes no code.
- **Fix:** `duplication-fix` queues routed task chains.
- **Ratchet metric:** None.
- **Readiness check:** e.g. `patrol-coverage`, `no-stale-duplication-pattern`.
- **Pattern flow:** Step 7b drafts a `proposed_pattern` for `.shipwright/patterns/` (not written here); `duplication-fix` may add it in the final PR, with an empty baseline, when it is exact.
- **Suppressions:** accepted debt (`rule: duplication`) in `.shipwright/suppressions.yml` is not promoted.

---

## Setup: Parse Arguments

`--repo org/repo` is **required**. This skill scans exactly one repo per run (the
`duplication-patrol` system cron queues one task per repo). If `--repo` is missing
or not in `org/repo` form, print this usage error and stop without scanning:

```
--repo is required.
Usage: /shipwright:duplication-scan --repo org/repo [--summary] [--dry-run]
```

Work in a worktree of that repo (never edit the `repos/` checkout directly) and run
the survey against it. Note the checked-out commit (`git rev-parse HEAD`) — it is
recorded with the run. The cron id used with the recorder below is
`duplication-patrol`. See the system-cron contract in `docs/task-store.md`.

Flags:

- `--summary` — print counts to stdout; skip writing `docs/patrols/duplication.md`
  (findings and the run record are still written)
- `--dry-run` — run the full scan (survey, churn-weighting, fingerprinting, counter
  updates) but write **nothing**: no findings upsert, no run record, no docs file, no
  PR. Print what would have been written instead. The legacy import is also skipped
  (the legacy file is left untouched).

---

## Step 1: Load the Suppressions (Accepted Duplication Debt)

Accepted duplication debt is recorded as `rule: duplication` entries in the scanned
repo's `.shipwright/suppressions.yml`. See `references/suppressions-schema.md` for the
file schema and `references/decisions-registry.md` for the shared registry pattern.

1. Check for `.shipwright/suppressions.yml` in the project root. This is the only
   registry path: never read or write a decisions file under `.claude/shipwright/`, and
   never read a `docs/` decisions file.
2. **If it does not exist**, treat this as "no suppressions configured" and continue
   to Step 2 with an empty suppression list. Print: "No .shipwright/suppressions.yml
   found — no suppressions configured." This is not an error.
3. **If it exists**, validate it with
   `bun "${CLAUDE_PLUGIN_ROOT}/scripts/suppressions.ts" .shipwright/suppressions.yml`
   (non-zero exit: print the error, treat as an empty list, and note it in the
   summary; never abort the scan), then read it and keep only entries whose `rule` is
   `duplication`. Entries for other rules belong to other scans; ignore them.
4. Build an in-memory suppression list: for each `duplication` entry, its
   `match.pattern` (the pattern name), `reason` (rationale, and any revisit condition
   in prose) and `expires` (if any). An `accepted_risk` entry whose `expires` day
   (UTC) has passed is **expired** and no longer suppresses; a `false_positive` entry
   never expires, but if its `reason` states a revisit condition that has now been
   met, treat it as no longer suppressing.
5. Print the count of loaded suppressions, e.g. "Loaded 3 accepted-debt entries from
   .shipwright/suppressions.yml."

This suppression list is consulted twice later: once loosely during the survey (Step
3, to avoid wasting effort re-describing a pattern already accepted as debt) and once
authoritatively before promotion (Step 7, which is the actual gate).

---

## Step 2: Load the Ledger (PatrolFinding) and Import Legacy State Once

The ledger lives in the task store as `PatrolFinding` rows keyed by
`(cronId = duplication-patrol, repo, fingerprint)`. Read prior state through the
cron-run recorder:

```bash
bun ${CLAUDE_PLUGIN_ROOT}/scripts/cron-run-recorder.ts prior \
  --cron duplication-patrol --repo {org/repo} \
  --legacy-shape consolidation-ledger
```

It prints `{latest, findings, imported}` JSON (read-only). `findings` are the repo's
`PatrolFinding` rows (all pages already followed): each has `fingerprint`, `status`
(`tracking` | `ready_to_propose`), `firstSeen`, `lastSeen`, `occurrenceCount`,
`history`, and a `detail` object holding `class`, `responsibility`, `canonical_home`,
`description`, `files`, `notes`, `consecutive_stable_runs`, `occurrence_count` and `proposed_shape`.

**One-time legacy import.** This is the only step that touches the old agent-local
ledger (`state/consolidation-ledger.json`). When the store has no prior run for this
repo and the legacy file holds candidates for it, the recorder returns them under
`imported`, already filtered to this repo (other repos' entries are ignored). Treat
`imported.findings` as the prior ledger for this run, and log
`Imported {N} legacy duplication candidates for {repo}`. The recorder posts them
to the store and deletes the legacy file only after the `record` call in Step 8
succeeds, so a failed run leaves the file in place for a retry. After the import, no
step of this skill reads or writes that file again.

1. If both `findings` and `imported` are empty, the ledger is empty — a normal first
   run, not an error.
2. Effective prior counts: for each prior finding, the prior occurrence count is
   `max(occurrenceCount, detail.occurrence_count)` (an imported entry carries its
   legacy count in `detail.occurrence_count`). `consecutive_stable_runs`, `files`,
   `description`, `notes`, and the latest observation come from `detail`.
3. Keep every prior finding in memory — each is preserved untouched in Step 8
   unless this run's survey observed it.

---

## Step 3: Survey the Codebase (Judgment-Driven, Not a Clone Detector)

This is explicitly **not** an AST/token clone scan. Do not run or emulate jscpd,
SonarQube CPD, or a diff-based similarity tool. Instead:

0. **Pick one partition.** A run surveys exactly one partition, not the whole repo.
   A partition is one service or package: each top-level directory under the
   repo's source layout that holds its own code (a workspace member, a service
   directory, `plugins/shipwright/`). A repo with no such split is a single
   partition named `.`. List the partitions, then read
   `latest.machineState.partition_coverage` from Step 2 — a map of
   `{partition: ISO timestamp of the last run that covered it}`. Choose the
   partition with no entry, else the oldest timestamp (ties: alphabetical). Print
   `Partition this run: {name}`. Partitions that no longer exist are dropped from
   the map.
1. Read broadly across **the chosen partition's** source files (when scanning a target project rather than this repo
   itself, its own layout). Favor breadth over exhaustive depth: sample
   representative files across the partition rather than reading every file
   in full. Candidates may cite files outside the partition only when they
   duplicate code inside it.
2. Group what you read by **purpose**, not by literal text — e.g. "things that retry
   a flaky operation with backoff," "things that validate an env var is set and
   parseable," "things that paginate a REST API via a cursor header." A candidate
   pattern is any responsibility you observe implemented **independently in 2 or
   more places** — independently meaning neither implementation calls or extends the
   other; if both call a shared helper, that's not duplication, it's already
   shared.
3. **Canonical-home lens.** For rule-like responsibilities — authorization and
   scope, validation, classification, filtering and paging, client and auth
   construction — name the **one canonical home** that should own the rule (the
   existing module that already owns it, else the best-fit layer). Then flag every
   *other* place that re-implements the rule instead of calling that home; each is
   an occurrence, even if only one other place exists. Classify each candidate as
   `rule` (a rule-like responsibility, as above) or `utility` (a generic helper such
   as retry, formatting or parsing). The class decides the promotion threshold in
   Step 7.
4. For each candidate, record:
   - Its **class** (`rule` | `utility`), its **responsibility** (a short stable
     noun phrase, e.g. `scope check on task reads`) and its **canonical home**
     (the file or module that owns, or should own, the rule; for a utility with no
     clear owner, the directory holding most instances)
   - A one-to-two sentence **pattern description** (the responsibility being
     duplicated, written generically enough to still apply if a third instance
     appears with slightly different code)
   - The **involved files** (each file/module implementing the responsibility
     independently), with line ranges where practical
   - A short note on **why they look like the same responsibility** (what's
     structurally or behaviorally shared, even if no lines are shared verbatim) —
     retain this note; it is persisted to the finding's `detail` and `history` in Step 8 and is
     what future runs compare against to judge shape stability
5. Before finalizing a candidate, loosely check it against the suppression list from
   Step 1 — if a suppression's pattern description clearly matches, you may skip
   spending further effort refining that candidate's description now (it will be
   filtered authoritatively in Step 7 regardless, so this is just an effort-saving
   shortcut, not the enforcement point).
6. **Stay conservative.** This is the highest-uncertainty part of the whole skill —
   prefer fewer, higher-confidence candidates over a firehose of speculative ones.
   A weak or borderline candidate that shouldn't have been flagged pollutes the
   ledger and can falsely accumulate `occurrence_count` over unrelated runs. When in
   doubt, leave it out — a real duplication will keep showing up on its own in
   future runs.

---

## Step 4: Weight Candidates by Churn

For each candidate's involved files, compute a recency/frequency signal from git
history:

```bash
git log -1 --format=%cd --date=relative -- <file>
git log --since="90 days ago" --oneline -- <file> | wc -l
```

- The first command gives how recently the file was last touched (e.g. "3 days ago").
- The second gives how many commits touched it in the last 90 days (a frequency
  signal).
- For a multi-file candidate, take the **most recently touched** file's recency and
  the **sum** of the 90-day commit counts across all involved files as the
  candidate's churn signal.
- If git history is unavailable for a file (e.g. it's untracked or the command
  errors), treat that file's churn as unknown/zero rather than failing the whole
  candidate.

Rank candidates churn-first (most recently/frequently touched first) — this is a
prioritization signal for the report and for triage effort, not a filter. A dormant
candidate is still tracked in the ledger; it just surfaces lower in ordering and is
less urgent, since files nobody is editing don't suffer from the "update the same
logic in two places" pain this skill exists to catch.

---

## Step 5: Compute a Fingerprint and Match Against the Ledger

The fingerprint is the join key between this run's candidates and the ledger's prior
entries. Getting this wrong means the stabilization counter (Step 6) never
accumulates correctly, so keep it conservative and deterministic:

1. **Normalize** the candidate's responsibility and canonical home: lowercase,
   collapse whitespace, strip trailing punctuation.
2. **Fingerprint** = a stable hash (e.g. SHA-256, truncated to a short hex prefix
   for readability) of the responsibility plus its canonical home, e.g.
   `sha256(normalized_responsibility + "|" + normalized_canonical_home)`. The file
   list is **not** part of the key: a new file re-implementing the same
   responsibility adds an occurrence to the existing finding instead of resetting
   its history.
3. **Legacy-keyed findings.** Findings written before this scheme were keyed on
   description plus sorted file list. Leave them in place untouched (never rewrite,
   re-key or delete them) and treat them as *legacy-keyed*: if this run observes the
   same responsibility, match it to the legacy row by judgment (same responsibility
   and same files or home) and keep updating that row under its existing fingerprint.
   Only genuinely new candidates use the responsibility-plus-home key.
4. For each of this run's candidates, look up its fingerprint in the ledger's
   findings from Step 2.
   - **Match found** → this is a recurrence of a tracked candidate; proceed to
     Step 6 to update its counters.
   - **No match** → this is a brand-new candidate; create a new finding with
     `occurrence_count: 1`, `consecutive_stable_runs: 0`, `status: "tracking"`,
     and this run's single observation as its `detail`. The store sets
     `firstSeen`/`lastSeen` and the `history` entry.

Keying on responsibility and home means two unrelated patterns can collide only if
they share both; when a candidate's home is ambiguous, pick the more specific path
rather than a broad directory so unrelated rules stay apart.

---

## Step 6: Update Occurrence and Stability Counters

For every fingerprint match found in Step 5:

1. **Always increment `occurrence_count` by 1** (prior effective count from Step 2 plus one; the store's `occurrenceCount` is bumped by the same upsert).** A fingerprint match is by
   definition a recurrence of the same responsibility in the same canonical home, so the
   raw count always goes up.
2. **Judge shape stability** before touching `consecutive_stable_runs`. Compare this
   run's candidate description/structure notes (from Step 3) against the ledger
   entry's most recently recorded `history` entry:
   - If the new instance's description and the "why they look like the same
     responsibility" reasoning are **consistent** with the prior recorded shape
     (same responsibility, same general approach — e.g. still "retry a flaky
     network call with backoff," implemented the same way structurally) →
     **increment `consecutive_stable_runs` by 1**.
   - If the new instance's implementation approach has **diverged meaningfully**
     from what was previously recorded (a different algorithm, a materially
     different scope, or the responsibility has forked into something no longer
     well-described by the stored description) → **reset `consecutive_stable_runs`
     to 0**. Note this only fires on an existing fingerprint match — since the
     fingerprint (Step 5) is keyed on the responsibility and its canonical home, a
     change large enough to alter the responsibility itself (e.g. "retry with
     exponential backoff" becoming "cache the response") or to move it to a
     different canonical home would already produce a different fingerprint and
     register as a new candidate in Step 5, never reaching this branch. A changed
     description or file list alone does not change the fingerprint. What lands
     here instead is a matched fingerprint (same responsibility, same canonical
     home) whose recorded "why they look like the
     same responsibility" reasoning has drifted — e.g. the description still reads
     "retry a flaky network call with backoff" but this run's notes show the
     backoff calculation changed from exponential-with-jitter to a hardcoded fixed
     delay, a structural change not reflected in the (still-accurate-enough)
     generic description. Rule of Three applies to the *shape* stabilizing, not
     just the raw count — a candidate that keeps reappearing but keeps changing
     shape is not ready to propose a single canonical replacement for, because
     there's no settled target shape yet to propose.
   - This is a judgment call, not a mechanical diff — use the same reading
     comparison approach as Step 3. When genuinely unsure whether a change counts
     as divergence, treat it as divergence (reset) — the cost of under-promoting is
     low (it just tracks one more run), while the cost of over-promoting a still-
     shifting pattern is a report entry proposing a canonical shape that's already
     stale.
3. The store appends this run's observation to the finding's `history` when the
   upsert lands (Step 8) — prior history entries are never rewritten.
4. Set `detail.files`, `detail.description`, `detail.notes` to this run's
   observation (the store's `history` retains the full trail), and
   `detail.occurrence_count` / `detail.consecutive_stable_runs` to the new values.

---

## Step 7: Promote to `ready_to_propose`

For every candidate (new or matched) after Step 6's updates, evaluate promotion:

1. A candidate is promoted to `status: "ready_to_propose"` only if **all** of the
   following hold:
   - the class threshold is met — `rule` class: `occurrence_count >= 2` and
     `consecutive_stable_runs >= 1`; `utility` class: `occurrence_count >= 3` and
     `consecutive_stable_runs >= 2` (the Rule of Three, unchanged for utilities).
     A rule re-implemented outside its canonical home is costly at two copies —
     divergent authorization or validation is a defect, not just duplication — so
     rules promote earlier. A legacy-keyed finding with no recorded class is
     `utility`.
   - The candidate is **not suppressed** by the decisions registry loaded in Step 1
     — i.e. no accepted-debt entry's pattern description matches this candidate's
     description, *or* it matches but the suppression's revisit condition has been
     met (e.g. a stated revisit date has passed, or a stated occurrence threshold
     has now been exceeded). If a suppression matches and its revisit condition has
     **not** been met, the candidate stays suppressed regardless of how high its
     counters are.
2. If both conditions hold, set `status: "ready_to_propose"` on the finding.
3. Otherwise, the entry's `status` stays `"tracking"` — it is **silently tracked**,
   not listed in the docs file. This is the core "watch, don't act immediately" behavior this
   system exists to implement: a candidate can sit at `occurrence_count: 5` with
   `consecutive_stable_runs: 0` indefinitely (kept reappearing, but never in a
   settled shape) and it will never be promoted until its shape stabilizes for two
   consecutive runs.
4. A previously-`ready_to_propose` entry that becomes newly suppressed (a
   suppression was added since it was promoted) should be demoted back to
   `"tracking"` — the decisions registry is authoritative and always re-checked
   fresh each run, never cached from a prior promotion decision.

### 7b. Draft a `proposed_pattern` for each promoted candidate

For every candidate promoted in this step (status newly or still `ready_to_propose`),
draft a `proposed_pattern` object for the finding `detail`: a pattern file that
would enforce the canonical home, in the schema of `references/patterns-schema.md`
(`id`, `kind`, `description`, `canonical_home`, `detector` with its `type` and
options, `paths`; a `single-home` detector with the `symbol` or `shape` fits most
rule-class candidates). Derive `canonical_home` from the candidate's own
`canonical_home`. When that home is a directory, set `detector.home` to a glob
covering it (e.g. `src/lib/http/**`) — the default home is `canonical_home` as an
exact glob and would not match files under it. **Never write it to the repo** — it lives only in the finding
`detail`; only the final PR of a `duplication-fix` task or chain commits a file, and only
when the rule matches the duplication exactly.

Validate each draft with the pattern loader before recording it:

```bash
bun ${CLAUDE_PLUGIN_ROOT}/scripts/validate-proposed-pattern.ts {proposal.json}
```

It prints `{ valid, errors }` and exits 1 when invalid. An **invalid proposal is
dropped**: omit `proposed_pattern` from that finding's `detail`, record the
validation errors in `detail.notes` (one line, prefixed `proposed_pattern dropped:`),
and leave the candidate `ready_to_propose` — a bad draft never blocks promotion
and never reaches the docs file.

---

## Step 8: Write the Docs File, Then Record the Run and Upsert Findings

Skip all of this under `--dry-run` (print what would be written instead).

### 8a. Write `docs/patrols/duplication.md` (readable only)

Build the file from the patterns that are open after Step 7 — the `ready_to_propose`
findings only (`proposed_pattern` drafts stay in the finding `detail` and are never rendered here). Tracking-but-not-yet-stable patterns stay in the store and never appear
in the file. The file is a human-readable list: per pattern a short title, why the
instances look like the same responsibility, the involved file paths, and the proposed
canonical shape. It carries **no** fingerprints, counters, sightings tables, run
history, resolved items or timestamps — all machine state lives in the task store, all
numbers in the run record. Order by churn (Step 4), highest first. It is capped at 150
lines: build it with `renderPatrolDoc` from
`${CLAUDE_PLUGIN_ROOT}/scripts/check-patrol-docs.ts` (one item per pattern; overflow
becomes a pointer line to the fix tasks).

Validate and detect material change against the repo's current file:

```bash
bun ${CLAUDE_PLUGIN_ROOT}/scripts/check-patrol-docs.ts {candidate.md} docs/patrols/duplication.md
```

It prints `{ violations, materiallyChanged }` and exits non-zero on violations. If
there are violations, fix the candidate and re-run; never commit a file that fails.
If `materiallyChanged` is false (including a timestamp-only change or a pure
reorder), **write nothing and open no PR** — the unchanged file opens no PR. When it
is true, commit the file on a docs branch (`docs/duplication-patrol-{YYYYMMDD}`)
in the repo's worktree and open a docs PR (first run `gh label create shipwright --description "Opened by a Shipwright agent" --color 4F8EF7 --force`, then `gh label create cron:duplication-patrol --description "Opened by a Shipwright agent" --color 8B5CF6 --force`, then `gh pr create ... --label shipwright --label cron:duplication-patrol`), using the same docs-PR
path as `/shipwright:test-readiness` (reuse an existing open docs PR for the patrol
rather than opening a second one). The file is skipped under `--summary`.

### 8b. Record the run and upsert the findings

Write a result file (e.g. `/tmp/duplication-result-{ts}.json`) and post it:

```bash
bun ${CLAUDE_PLUGIN_ROOT}/scripts/cron-run-recorder.ts record \
  --cron duplication-patrol --repo {org/repo} --commit {HEAD sha} \
  --result /tmp/duplication-result-{ts}.json \
  --legacy-shape consolidation-ledger
```

The result file is `{ "outcome": "ok" | "no_op", "metrics": {...}, "machineState": {...}, "findings": [...] }`:

- `findings`: one `{ fingerprint, status, detail }` per candidate **observed this
  run** (new or matched), with `status` `tracking` or `ready_to_propose` and
  `detail` = `{ class, responsibility, canonical_home, description, files, notes, consecutive_stable_runs, occurrence_count, proposed_shape, proposed_pattern }` (`proposed_pattern` only on `ready_to_propose` findings, only when valid — Step 7b).
  The store upserts them: new fingerprints get `occurrenceCount` 1, continued ones
  `+1`, `lastSeen` updates, and a `history` entry is appended. Prior findings not
  observed this run are simply not sent — they stay in the store unchanged (a single
  miss is not evidence of resolution, so never delete or decay them). When Step 2
  returned `imported`, the recorder posts those legacy findings first.
- `metrics`: numeric counts for this run — `new`, `matched`, `promoted`,
  `ready_to_propose`, `tracking`, `suppressed`, `docs_pr` (1 if a docs PR was opened),
  `partitions_total` (partitions in the repo) and `partitions_covered_recent`
  (partitions whose last coverage, including this run, is within the last 28 days).
- `machineState`: `{ "partition": "{name covered this run}", "partition_coverage": { "{partition}": "{ISO time last covered}" } }` —
  the prior map from Step 3 with this run's partition set to the run's start time.
  A run recorded as `failed` does not update the map.
- `outcome`: `no_op` when nothing was observed and nothing changed, else `ok`.

The recorder posts **exactly one run** per invocation. If the scan itself fails
part-way, record the run with `{ "outcome": "failed", "metrics": {} }` and stop.
`--summary` still records the run and findings (only the docs file is skipped), so
the next run's counters stay correct.

---

## Step 9: Print Summary

Always print a summary to stdout after the scan:

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
DUPLICATION SCAN COMPLETE — {org/repo}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  Partition covered this run:        {name}   ({covered_recent}/{total} covered recently)
  New candidates tracked this run:   {N}
  Candidates promoted this run:      {N}   (ready_to_propose)
  Total tracked, not yet ready:      {N}   (status: tracking, in the store)
  Suppressed by decisions registry:  {N}

{docs PR opened: "  Docs PR: {url}" | no material change: "  docs/patrols/duplication.md unchanged — no PR."}
{If zero candidates are ready: "  ✓ No candidates ready to propose yet — {N} still accumulating stability."}

{If --dry-run: "Dry run — nothing written."}
{Else if --summary: "Summary only — docs file not written; findings and run still recorded."}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```

---

## Constraints (Do Not Violate)

- **`--repo org/repo` is required.** One repo per run; missing flag is a usage error.
- **No code changes.** This skill reads and reports only. The only things it writes
  are `docs/patrols/duplication.md` (via a docs PR, only on material change) and,
  through the recorder, the task store's findings and run record. Nothing is
  written in `--dry-run` mode.
- **No agent-local state.** The ledger is the store's `PatrolFinding` rows. The
  legacy agent-local ledger file is only ever read through the one-time import in
  Step 2.
- **No other git operations.** Beyond the docs branch/commit/PR in Step 8a, do not
  commit, branch, or stage anything. `git log` calls are read-only history
  inspection for churn-weighting.
- **No task-store task writes.** This skill never queues tasks — that is the
  `duplication-fix` skill's job. It only writes findings and the run record.
- **Not a clone detector.** Never substitute a token/AST similarity tool or a diff-
  based heuristic for the judgment-driven comparison in Step 3.
- **Multiple runs before proposing, always.** Never list a pattern in
  `docs/patrols/duplication.md` on its first observed occurrence — the Step 7 gate
  (`rule`: 2 occurrences and 1 stable run; `utility`: `occurrence_count >= 3` and
  `consecutive_stable_runs >= 2`) is not optional and does not have a "confidence
  override."
- **The decisions registry is authoritative and always re-checked live.** Never
  cache a past suppression decision — re-evaluate it every run against the current
  `.shipwright/suppressions.yml`.
- **Missing suppressions file is not an error.** Scan normally with an empty
  suppression list.
- **Never silently drop a prior finding.** A candidate not observed in this run's
  survey stays in the store unchanged.
- **The docs file lists open patterns only**, within the 150-line cap, with no count
  tables and no run history; an unchanged file opens no PR.
- **`--dry-run` mutates nothing.** No docs file, no PR, no findings, no run record.
- **No new coupling.** Everything this skill reads or writes stays inside
  `plugins/shipwright/`, `.claude/shipwright/` (read-only), the repo's
  `docs/patrols/` file, and the task store through the recorder.
