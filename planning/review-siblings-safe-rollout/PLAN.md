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
