# Plan: review-siblings-safe-rollout

## Pass 1 — 2026-12-18 — no registered spec (planned from a verbal description)

### Problem

Reviewers can read the agent's other cloned repos ("siblings") to check the other side of an interface a diff touches. The
feature shipped with a private-detail scan (`check-review-disclosure.ts`) that rewrites any finding that looks like it copies
private code. In practice the scan was slow (a recursive search of whole clones, dependency folders included, one clone after
another under a 30 s budget), failed closed, and replaced ordinary same-repo findings with a fixed sentence that patch cannot
act on. Three pull requests were blocked this way within hours, none by a real leak. Related gaps surfaced on the way: the
review-pass write fails silently (and the originals it should keep are lost), the fallback review body drops its summary, the
scan's failure reason is discarded, and the human-friction pass still reads a configured list of agent logins that cannot work
when agents and their authentication change. Separately, "breaking change" and "dependency" are described four slightly
different ways across commands, skills and templates, and one command names a repo-specific package scope.

### Principles for this pass

- The plugin stays generic. Nothing here names a repo, org or package; repo-specific enforcement (for example a CI
  breaking-change gate) stays in that repo and is out of scope.
- Gather data before blocking. Sibling-based findings are recorded, not posted and never blocking, until the owner promotes a mode.
- Never post private sibling content on a public PR. Prefer making that structurally impossible over detecting it.

### Design

**Rollout ladder** — one setting, `SHIPWRIGHT_REVIEW_SIBLINGS`, unset or unknown means `report`:

| Mode | Siblings offered | Sibling findings | Scan | On a scan hit or failure |
|---|---|---|---|---|
| `off` | none | none | no | n/a |
| `report` | private PR: any; public PR: public only | advisory, stored, not posted | no (nothing private is offered to a public PR) | n/a |
| `report-private` | a public PR also gets private siblings | advisory, stored, not posted | yes | affected findings held as advisory; never blocks |
| `enforce` | same as `report-private` | posted as normal findings | yes | finding withheld with the fixed sentence; PR escalates |

- The scan decides for itself. It runs on a public PR whenever a private clone exists, in the last two rungs. It never depends
  on a reviewer's report of what it read. Reported siblings are data: they mark advisory findings and feed the usefulness numbers.
- The scan searches tracked files with `git grep` and returns a status, a reason and a duration, all recorded on the pass.
- Fork PRs keep their existing rule (no private sibling offered).
- Advisory findings are stored in the review pass (task store), reachable through a cross-PR list endpoint and a metrics view.
  An admin UI page is a later follow-up in the admin app's own repo and is not queued here.
- Promotion between rungs is the owner's call, using the criteria written into the docs task (proposed defaults: 30 reviews with a
  sibling opened, at least 60% of advisory sibling findings substantiated by the verifier, at least 3 findings no same-repo reviewer raised).

**Other fixes**
- The pass write reports a real failure (not an unconditional warning), skips the review-id PUT when no pass exists, and keeps each
  commit's originals in its own file.
- The friction pass identifies the agent from its runtime GitHub identity (`getCurrentUser`, works for an App or a token); the
  logins variable is removed.
- One generic breaking-change and dependency reference, linked from `plan-session`, the code reviewer, the review and planning
  templates and the dev-task handoff.

### Breaking Change Safety

All schema changes are additive (nullable or defaulted columns), so the task-store task is safe to deploy standalone. Removing the
logins variable (3.1) changes no API: a value an operator still sets is ignored, and the docs say so. The sibling visibility rule
tightens an existing default (public PR + private sibling is no longer offered unless the mode is `report-private` or `enforce`).
No consumer is renamed or removed.

### Tasks

| Task | Title | Depends on | Priority |
|---|---|---|---|
| 1.1 | fix: review-pass write warns only on a real failure; originals kept per commit | — | medium |
| 1.2 | feat: record sibling usage and an advisory marker on review passes | — | medium |
| 1.3 | feat: list advisory sibling findings across PRs | 1.2 | medium |
| 1.4 | feat: report sibling usefulness in the metrics service | 1.3 | medium |
| 2.1 | feat: reviewers report the siblings they opened | 1.2 | medium |
| 2.2 | feat: sibling rollout mode and tighter visibility rule | — | high |
| 2.3 | feat: skip the private-detail scan unless the mode needs it | 2.2 | high |
| 2.4 | fix: scan with git grep; report reason and duration | — | medium |
| 2.5 | feat: hold sibling-based findings as advisory outside enforce | 1.1, 1.2, 2.1, 2.2 | medium |
| 2.6 | feat: hold findings on a scan hit or failure (report-private); keep the fallback summary | 1.2, 2.2, 2.3, 2.4, 2.5 | medium |
| 2.7 | fix: stop guessing at a prior finding whose original is unreadable | 1.1 | medium |
| 3.1 | refactor: friction pass uses the runtime GitHub identity; drop the logins variable | — | medium |
| 4.1 | docs: one generic breaking-change and dependency reference | — | medium |
| 5.1 | docs: rollout modes and promotion criteria | 1.4, 2.6 | medium |

### Dependency Map

Generated from the Tasks table above; the task store holds the same edges. Each line lists what a task needs and what it unblocks.

```
1.1  needs: nothing                unblocks: 2.5, 2.7
1.2  needs: nothing                unblocks: 1.3, 2.1, 2.5, 2.6
1.3  needs: 1.2                    unblocks: 1.4
1.4  needs: 1.3                    unblocks: 5.1
2.1  needs: 1.2                    unblocks: 2.5
2.2  needs: nothing                unblocks: 2.3, 2.5, 2.6
2.3  needs: 2.2                    unblocks: 2.6
2.4  needs: nothing                unblocks: 2.6
2.5  needs: 1.1, 1.2, 2.1, 2.2     unblocks: 2.6
2.6  needs: 1.2, 2.2, 2.3, 2.4, 2.5 unblocks: 5.1
2.7  needs: 1.1                    unblocks: nothing
3.1  needs: nothing                unblocks: nothing
4.1  needs: nothing                unblocks: nothing
5.1  needs: 1.4, 2.6               unblocks: nothing
```

2.2 and 2.3 are first in the queue (high priority): once both ship and the reviewing agents run the new plugin, the default mode
(`report`) skips the scan and the false-positive blocks stop.

### Decisions (from the planning conversation)

- Advisory sibling findings are stored in the review pass; they are not posted.
- Default mode is `report`.
- The scan is not retired: it is tied to private siblings on public PRs (`report-private`, `enforce`) and made fast and observable.
- `enforce` may block (a decision made when choosing to enforce); `report` and `report-private` never block.
- The scan runs regardless of what a reviewer reports having read.
- Out of scope: any repo-specific breaking-change gate; the admin UI page; reviewers shipped in other plugins beyond tolerating the new optional fields.

## Pass 2 — 2026-12-21 — follow-up to pass 1 (no new spec)

### Problem

Pass 1 shipped the sibling rollout ladder. Two things then went wrong in practice, both traced to steps that live only in the review skill's prose. A reviewer on the current plugin in the default `report` mode hand-ran the disclosure script with `mode: report`; the script only treats `report-private` specially, so it behaved as `enforce` and replaced a sentence with the privacy placeholder. The same run skipped the review-pass write (Step 11a), so no original was stored and the finding could not be read later. Separately, patch posts its withheld-finding comment once per cycle and a single withheld thread stops it from working any other finding on the PR.

### Design

- **Mechanical gate.** The disclosure script decides for itself: it returns `skipped` unless the mode is `report-private` or `enforce`, reading `SHIPWRIGHT_REVIEW_SIBLINGS` when the caller omits the mode, and prints its own proof line (6.1).
- **One call for the pass write.** A script builds, stamps and posts the review pass and prints one result line or the exact failure; the review skill's Step 11a runs only that script (6.3). The stamp script supplies the plugin version and model, so the model does no extra work. Review passes store the plugin version and model only (`pluginVersion`, `stampModel`); run kind (`ranBy`) is not recorded on passes. Each pass already records which build produced it (see the correction note, 6.2).
- **Measured misses.** Step 11a joins the required-steps list; a skipped write becomes a recorded miss, never a block in the default `report` gate mode. The disclosure check stays off the list (6.4).
- **Patch.** The withheld-finding comment is posted once per PR (6.5). A withheld thread no longer ends the findings lane: patch works every other finding and escalates only the withheld ones (6.6).

### Breaking Change Safety

All additive: one nullable column (6.2, safe to deploy standalone), script behavior changes that only tighten when a check runs, and skill wording. No consumer is renamed or removed. Safe to deploy standalone: yes for every task given the dependency order below (6.3 waits for 6.2 so the store accepts the new field).

### Tasks

| Task | Title | Depends on | Priority |
|---|---|---|---|
| 6.1 | fix: make the disclosure script skip itself unless the sibling mode needs it | — | medium |
| 6.2 | feat: record the plugin version on review passes | — | medium |
| 6.3 | feat: write the review pass with one script call | 6.2 | medium |
| 6.4 | feat: record a skipped pass write as a missed step | 6.3 | medium |
| 6.5 | fix: post patch's withheld-finding comment once per PR | — | medium |
| 6.6 | feat: let a withheld thread not stop patch from working the other findings | 6.5 | medium |

### Dependency Map

Generated from the Tasks table above; the task store holds the same edges.

```
6.1  needs: nothing  unblocks: nothing
6.2  needs: nothing  unblocks: 6.3
6.3  needs: 6.2      unblocks: 6.4
6.4  needs: 6.3      unblocks: nothing
6.5  needs: nothing  unblocks: 6.6
6.6  needs: 6.5      unblocks: nothing
```

Not carried: none. Every requirement raised in this pass maps to a task: the mechanical gate (6.1), the single-call pass write and plugin version (6.2, 6.3), a measured skip (6.4), the once-per-PR comment (6.5) and the withheld thread not blocking other findings (6.6). The sentinel secret sweep raised in the same conversation is tracked under the config-ux session (config-ux-12.3), not here.

### Decision Log

- Withheld-thread handling: include 6.6 now, although the placeholder only appears in `enforce` or a hand-run; the owner chose to include it.
- Required steps: add 11a, not 10.4 (confirmed with the owner); a miss is recorded and never blocks in the default gate mode.
- Plugin version: read by the stamp script, recorded on the pass; the agent does nothing extra.
- Not queued: the duplicate-review skip message, and runs left `RUNNING` after a restart (admin queue page); both need their own design.
- Priority: medium on all six.

HITL scan: no tasks require human steps.

### Correction (2026-12-21): task 6.2 superseded

Task 6.2 (a nullable plugin version column on review passes) was planned without checking whether the field already existed. It does: another task (`one-shot-evidence-6.1`, deployed) added the plugin version and model (`pluginVersion`, `stampModel`) to review passes in migration `20261219020000_add_run_stamp`, accepted by the review-pass POST and returned by the GET. Run kind (`ranBy`) is stored only on plan documents and is not recorded on passes. That design is first-stamp-wins, so a re-sent pass keeps the stamp of the run that first wrote it; the acceptance criterion here that a re-send replaces the version was an assumption and is not adopted. Task 6.2 is cancelled as already done, and task 6.3 no longer depends on it: the single-call pass script posts the version from the stamp script into the existing field. The Dependency Map above shows the edge as originally planned; it is superseded by this note (passes stay append-only).
