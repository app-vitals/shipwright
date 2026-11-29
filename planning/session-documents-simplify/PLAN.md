# Plan: session-documents-simplify

Home repo: `app-vitals/shipwright` · sole target repo · no spec file (requirements came from the planning conversation; see Decision Log).

## Problem

Session documents (`PlanDocument`) are over-built in some places and have gaps in others:

- `state` (`draft | pr_open | merged | abandoned`) is stored, and only a 24h reconciler sweep moves it. It needs a GitHub credential, so a merged docs PR can show `pr_open` indefinitely. Admin cannot call GitHub, so it cannot derive state itself.
- The plan document never gets a `prUrl` (`plan-session` opens the docs PR but never records it), so the plan has no PR link and no status.
- The sessions index "N specs · unmerged" cell is computed from that stale `state`, ignores plans, and duplicates information already on the detail page.
- `owner` on a document always equals the session owner; `plannedAt`, `commitSha` and `title` are not shown anywhere useful once state is derived.
- `/prd` and `/plan-session` make 11-13 store calls (and the docs-PR bash block is duplicated in both), several of them steps an agent can skip (recording `prUrl`, releasing the lock, closing the initiative).

## Design

**Business logic / DB.** The task store already has a `PullRequest` row (`repo`, `prNumber`, `state`) for every docs PR that passed through the pipeline. A document's PR status is derived by parsing `prUrl` to `(repo, prNumber)` and joining that row: `prState: "open" | "merged" | "closed" | null` (`null` = no `prUrl`, or no PR record). No GitHub call, nothing stored. "Planned" is derived from tasks: a spec is planned once a `Task` carries its `specDocumentId`; a spec whose docs PR is `closed` is excluded from the unplanned set. `PlanDocument` loses `state`, `owner`, `plannedAt`, `commitSha`, `title`; it keeps `kind`, `number` (still the document key; `/prd` allocates `SPEC-NNNN` from it), `repo`, `path`, `repos`, `prUrl`, `originTaskId`. Session `owner` (already on the session) is the only owner.

**APIs.** `GET /sessions/{slug}` and `GET /documents` return each document with derived `prState` and, for specs, derived `planned`; one session read now covers what the commands used three calls for. `POST /sessions/{slug}/plan` additionally: stamps `owner` on created tasks from the session, releases the planning lock for `holder` on success, accepts `closes: {taskId}` to mark an initiative/prd task done and link the plan, and returns 400 when a listed spec has no task referencing it. `POST /documents` with `originTaskId` links and closes the same way for `/prd`. Removed body fields from old plugins are accepted and ignored; `GET /documents?owner=` is removed.

**Views.** Session detail Documents table: Kind (enum badge), Path (links to the file on `main` when merged or when there is no PR, to the PR while open), PR status badge. Sessions index: Documents column and `documentsSummary` removed. Spec counts, Planned, Owner and the free-form Document label are gone everywhere.

**Plugin.** One shared script opens the docs PR (worktree, secret scrub, PR) **and** PATCHes `prUrl` for the session's documents, replacing the two copied bash blocks and the skippable PATCH step. `/plan-session` shrinks to: session read, lock, agent config, two task reads, one plan POST. `/prd` to: session read, one document POST, the script. Dropped: scope preflight and its best-effort admin check (the plan POST already 403s), `DOCS_API=off` fallback, owner/initiative resolution (`--owner` else git email, sent once), lazy registration and the shared registration module, the operator registration script.

**Complexity risks accepted.** (1) Old sessions: 25 of 31 sessions with specs have no task carrying `specDocumentId`, so derived "planned" shows their specs as unplanned. Accepted by the owner, no backfill. (2) Docs PRs with no `PullRequest` row show no PR status (link falls back to the file on `main`). (3) Admin and task-store deploy independently of installed plugins, hence ordering below and the ignore-removed-fields rule.

**Test reasoning.** Pure derivations (PR-url parse, status mapping, planned) are unit tests; store behavior runs as integration tests against real Postgres; route contracts as smoke tests via `app.request()`; admin rendering as unit tests on the render fragments plus the existing session-detail smoke test; command/script wording as content tests. No `mock.module()`.

## Tasks

| Task | Title | Layer | Deps | Model |
|---|---|---|---|---|
| session-documents-simplify-1.1 | feat: derive document PR status and planned-ness in the task store | API | — | sonnet |
| session-documents-simplify-1.2 | feat: let plan and document writes do the session bookkeeping | API | 1.1 | sonnet |
| session-documents-simplify-1.3 | feat: show kind, path link and PR status in the session documents table | Frontend | 1.1 | sonnet |
| session-documents-simplify-1.4 | feat: one docs-PR script and a shorter call set for prd and plan-session | CLI | 1.1, 1.2 | sonnet |
| session-documents-simplify-2.1 | refactor: delete the plan-document reconciler | Background | 1.3 | haiku |
| session-documents-simplify-2.2 | refactor: delete lazy planning-document registration and the operator script | CLI | 1.4 | haiku |
| session-documents-simplify-2.3 | feat: drop state, owner, plannedAt, commitSha and title from PlanDocument | Database | 1.1-1.4, 2.1, 2.2 | opus |

## Dependency Map

```
[START]
  └─ 1.1 derive prState + planned
        ├─ 1.2 plan/document write bookkeeping
        │     └─ 1.4 docs-PR script + shorter prd/plan-session ─┐
        │           └─ 2.2 delete lazy registration + operator script ─┐
        └─ 1.3 admin documents table + sessions index              │   │
              └─ 2.1 delete reconciler ───────────────────────────┐│   │
                                                                  ▼▼   ▼
                          2.3 drop PlanDocument columns (needs 1.1, 1.2, 1.3, 1.4, 2.1, 2.2)
```

| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| 1.1 | — | 1.2, 1.3, 1.4, 2.3 | |
| 1.2 | 1.1 | 1.4, 2.3 | |
| 1.3 | 1.1 | 2.1, 2.3 | |
| 1.4 | 1.1, 1.2 | 2.2, 2.3 | |
| 2.1 | 1.3 | 2.3 | |
| 2.2 | 1.4 | 2.3 | |
| 2.3 | 1.1-1.4, 2.1, 2.2 | — | |

## Breaking Change Safety

Add -> migrate -> remove: 1.1/1.2 add (derived fields, new optional body keys), 1.3/1.4 migrate every reader and writer (admin UI, plugin commands), 2.1/2.2 delete the writers of the legacy columns, 2.3 drops the columns. Consumers found: admin UI (`session-documents.ts`, sessions list, work-item pages), `plugins/shipwright/scripts/register-planning-documents.ts`, `scripts/register-planning-sessions.ts`, `prd.md`, `plan-session.md`, the task-store skill, the MCP tool allowlist, docs. Installed plugins can lag the store, so 2.3 keeps accepting (and ignoring) the removed body fields. `GET /documents?owner=` has no caller in this repo (strict query rejection returns 400 for it after 2.3). Safe to deploy standalone: 1.1 yes, 1.2 yes, 1.3 yes (needs 1.1 deployed), 1.4 yes, 2.1 yes, 2.2 yes, 2.3 yes (after its deps).

## Decision Log

- spec file: none — the planning conversation was the spec, so the plan registers no spec document and `specs` is empty.
- owner: left empty on this session — no requester email was available to the planner.
- `plannedAt`: derived from tasks (explicitly chosen by the owner) — no backfill; old single-spec sessions show unplanned specs.
- `number` kept as part of the document key — `/prd` allocates `SPEC-NNNN` from it; hidden from every UI.
- Lock: kept (one acquire call), release made automatic in the plan POST.
- Preflight/admin scope check, `DOCS_API=off`, lazy registration, operator registration script: removed per the call-count audit.
- Deleting the operator script and its CLAUDE.md entry accepted since the backfill it served is declined.
