# Plan: account-members (SWI-9)

Source: task-store initiative SWI-9 "Task store: accounts and users" (no PRODUCT-SPEC; the design below was settled in the planning conversation with Dan, 2026-11-19).

## Pass 1 - 2026-11-19 - SWI-9

### Design
Build on the existing platform models (`@app-vitals/agent-admin`, source in `app-vitals/agent/admin`): `Account`, `AccountMember`, `AgentMember`, `Agent.accountId`. No `User` table.

- **User principal:** `AccountMember.id` is the stable user id. Email stays the lookup, never the key; email is the only display value (no name field).
- **Agent principal:** `Agent.id`. Agents are already in an account through the nullable `Agent.accountId`; no agent row in `AccountMember` (its `email` is required and unique).
- **Ownership:** `ownerId` + `ownerType` (`user|agent`) on Task, Session and PlanDocument. Scanner and cron-filed tasks are owned by the filing agent.
- **One account per user:** kept as the existing DB unique on `AccountMember.email`. Dropping it is the multi-account step.
- **Roles:** `owner | member` kept as is; owner = admin.
- **Task-store `accountId`:** stays a string stamped from the token's agent via the scope resolver; no cross-DB foreign key (separate schemas).
- **Backfill:** each email-to-id backfill has a `--dry-run` reporting unmapped values, an overrides file for hand matches, and sets unmapped to null. Old email columns are dropped only after zero unexplained nulls.
- **Sequencing:** expand (agent) then release gate then migrate (shipwright) then contract. Tasks that touch list-endpoint filters, admin tables or reconcilers depend on TPG-3.1 (task-store-pagination).
- **Out of scope:** SWI-10 (server-allocated ids, builds on this) and SWI-11 (team ownership, depends on SWI-9).

### Decision Log
- Keep `AccountMember.email` unique: Dan, existing constraint already gives one-account-per-user and nothing in the request needs it changed.
- Keep roles `owner|member`: renaming costs a data migration for no gain.
- Agent membership via `Agent.accountId`, not `AccountMember`: no email on agents; the link already exists. `Agent.accountId` stays nullable.
- No design-doc task: settled in conversation.
- Full migration to ids with backfill (not the lighter email-keyed option): Dan wants data cleaned up and email resolved by lookup.
- Always render email for display: consistency.
- owner left empty on tasks: no owner resolved for this session.

### Tasks
| Task | Repo | Title | Depends on | HITL |
|---|---|---|---|---|
| ACM-1.1 | agent | feat: principal lookup API and nullable memberId columns | - |  |
| ACM-1.2 | agent | feat: memberId backfill script with dry-run | 1.1 |  |
| ACM-1.3 | agent | chore: run memberId backfill on prod (dry-run, hand-match, apply) | 1.2 | HITL |
| ACM-2.1 | shipwright | chore: wait for @app-vitals/agent-admin with principal lookup in shipwright | 1.1 |  |
| ACM-3.1 | shipwright | feat: ownerId and ownerType on Task, Session and documents, with backfill script | 2.1 |  |
| ACM-3.2 | shipwright | chore: run owner backfill on prod (dry-run, hand-match, apply) | 3.1 | HITL |
| ACM-3.3 | shipwright | refactor: admin UI and owner filters read ownerId, display email via lookup | 3.2, TPG-3.1 |  |
| ACM-3.4 | shipwright | feat: scanner and cron-filed tasks owned by the filing agent principal | 3.1, TPG-3.1 |  |
| ACM-4.1 | agent | refactor: per-user tables read memberId, email via lookup | 1.3, 2.1 |  |
| ACM-5.1 | agent | refactor: drop email key columns from per-user tables | 4.1, 3.3 |  |
| ACM-5.2 | shipwright | refactor: drop Task.owner and the other email owner columns | 3.3, 3.4 |  |

### Dependency Map
```
ACM-1.1 (agent: lookup API + memberId cols)
  ├─ ACM-1.2 backfill script ── ACM-1.3 HITL run ──┐
  └─ ACM-2.1 release gate (shipwright)              │
        ├─ ACM-3.1 owner cols + script ── ACM-3.2 HITL run
        │     ├─ ACM-3.3 UI/filters (also TPG-3.1) ──┐
        │     └─ ACM-3.4 agent-owned tasks (also TPG-3.1) ──┐
        └─ ACM-4.1 per-user tables on memberId (also needs 1.3)
ACM-5.1 drop email keys (agent): 4.1, 3.3
ACM-5.2 drop email owner (shipwright): 3.3, 3.4
```
Breaking-change safety: every removal (5.1, 5.2) comes after its consumers migrate (4.1, 3.3, 3.4) and is gated on a zero-unexplained-null check. 1.1, 3.1 are additive.

## Pass 2 - 2026-11-19 - consumer compat unblock for ACM-1.1

**Problem.** app-vitals/agent PR #266 (ACM-1.1) adds nullable `memberId` to AgentMember. Its `shipwright consumer compat` check typechecks shipwright against the PR build and fails: shipwright test mocks return AgentMember rows without `memberId`. ACM-1.1 was blocked on this.

**Design.** Add `memberId: null` to the mock return shapes in five shipwright smoke test files. The change is additive and must typecheck against both the pinned 1.73.0 and the #266 build. No production code changes.

| Task | Repo | Title | Depends on |
|------|------|-------|-----------|
| ACM-6.1 | app-vitals/shipwright | test: add nullable memberId to AgentMember mocks for consumer compat | none |

ACM-1.1 now depends on ACM-6.1. Once ACM-6.1 merges, re-run the check on #266 and unblock ACM-1.1 (POST /tasks/ACM-1.1/unblock).

Breaking Change Safety: safe to deploy standalone (test fixtures only).

### Decision Log
- Milestone number: defaulted to 6 (highest existing is 5) per the append rule, even though it gates milestone 1.
- Single task, haiku tier: five fixture files, no logic.

## Pass 3 - 2026-11-28 - owners live on sessions

**Problem.** After the ACM-3.2 backfill:
- Writes store `ownerId` only when the caller sends it. Changing only `owner` leaves the old `ownerId` in place, and tasks that inherit a session's owner get no id.
- `/prd` and `/plan-session` defaulted the owner to the git commit email, which is a personal or bot address, not necessarily the requester's account email.
- ACM-5.2 drops the email owner columns without a fresh backfill and check.

A live check found every task and document that has an owner matches its session's owner. No unowned task sits under an owned session.

### Design
- **Session is the only owner.** Tasks and documents read their session's owner. A plan or PRD write that carries an owner still sets the session's owner when it has none. A task with no session has no owner. A session cannot record separate task or spec authors.
- **Callers send an email, optionally an id.** An explicit `ownerId` wins. Otherwise the task store resolves the email through the admin principal lookup (it already holds the agents-service URL and key). When the email changes, the id is re-derived, or cleared if there is no match. An unchanged email keeps its id, so hand-matched backfill rows survive. A lookup outage never fails a write.
- **Choosing an owner:** `--owner`, then an email the user asked the agent to remember, then the Slack sender's email. In a local interactive run with none of these, ask and offer to remember it. Otherwise leave it blank. The git commit email is not used. Owners are never written to committed files.
- **Slack prefix:** the runtime prefixes messages with `[Name <email>]: ` when it knows the email, else `[Name]: `. Web chat is out of scope.
- **Updating an owner:** the existing `PATCH /sessions/{slug}` with an email, plus an "Assign to me" action on the session page.
- **Existing work:** ACM-3.3 finishes as planned; ACM-8.6 then moves its task and document reads to the session. ACM-8.6 also removes the task-level agent ownership added by ACM-3.4, so the filing agent is no longer recorded through owner fields.
- **Column drops come last, ordered by dependencies.** ACM-5.2 also drops the task and document id columns and keeps accepting an owner email as API input. A dependency is satisfied at merge and the drops cannot be undone, so ACM-8.7 (HITL) first confirms ACM-8.6 is deployed, runs a fresh backfill check on prod and records the decision on unmapped owners.

### Tasks
| Task | Repo | Title | Depends on | HITL |
|---|---|---|---|---|
| ACM-8.1 | shipwright | feat: keep session ownerId in sync with the owner email and verify the backfill | 3.4 | |
| ACM-8.2 | agent | feat: include the Slack sender email in the message prefix | - | |
| ACM-8.3 | shipwright | feat: plugin commands pick the session owner from the requester, not git config | session-documents-simplify-1.4 | |
| ACM-8.4 | shipwright | feat: Assign to me on the admin session page | 8.1 | |
| ACM-8.5 | shipwright | chore: rerun the session owner backfill on prod and verify | 8.1 | HITL |
| ACM-8.6 | shipwright | refactor: read task and document owners from the session | 3.3, 8.5 | |
| ACM-8.7 | shipwright | chore: confirm prod is ready for the owner column drops | 8.6 | HITL |

Changes to existing tasks: ACM-5.2 also depends on ACM-8.1 to 8.7. `session-documents-simplify-2.3` also depends on ACM-8.1, which stops the backfill reading the document owner column it removes.

### Dependency Map
```
ACM-3.4 (merged) ─ ACM-8.1 ─┬─ ACM-8.4
                            └─ ACM-8.5 (HITL) ─┐
ACM-3.3 (in progress) ─────────────────────────┴─ ACM-8.6 ─ ACM-8.7 (HITL) ─ ACM-5.2
ACM-8.2 (no deps)
session-documents-simplify-1.4 (merged) ─ ACM-8.3
ACM-5.2: 3.3, 3.4, 8.1-8.7
```

### Breaking Change Safety
- 8.1 to 8.4 are additive or change defaults only. Safe to deploy standalone.
- 8.6 stops using task and document owner fields but keeps them in request and response shapes. Older callers that send them are accepted and ignored; response values come from the session. No column is dropped.
- Until 8.1, 8.5 and 8.6 are deployed, ACM-3.3's id-based task filters can miss rows without a correct `ownerId`. Accepted so ACM-3.3 can finish.
- The Slack prefix change puts sender emails into agent transcripts. No code in either repo parses the prefix.

### Decision Log
- Callers are not required to send `ownerId`: they know at most an email, and the lookup is admin-only.
- Owners only on sessions: chosen over keeping task and document owners.
- ACM-3.3 left running rather than blocked.
- Shared no-reply owners stay unmapped; they can be reassigned from the session page or API.

## Pass 4 - 2026-11-28 - every principal has an account member record

**Problem.** Since ACM-4.1, per-user rows are read by `memberId`, but nothing ensures a person has an `AccountMember`.
- Adding an agent member without one saves a row with no `memberId`: it is hidden from the member list, grants no access, and a re-add is ignored.
- Chat watches and push subscriptions can be saved without a `memberId`, and notifications skip them.
- Removing an account member leaves related rows pointing at the old id.
- The shipwright admin extension writes notification prefs by email with no `memberId` and reads that table itself. ACM-5.1 drops the email columns without depending on a change there.

Live check: some chat watch rows written between the ACM-1.3 backfill and the ACM-4.1 release have no `memberId`, although their user has a record (likely written by the older code). The other three tables had none missing or dangling.

### Design
- **One ensure rule:** reuse the email's record unchanged. Otherwise create it with role `member` in the agent's account, or in the only account when the agent has none and exactly one account exists. Otherwise fail with a clear message.
- **Where it applies:** adding an agent member (including during agent creation) and platform admin sign-in. Creating a record while adding someone requires a platform admin or the target account's owner. Sign-in is never refused when no record can be created.
- **Fill missing ids:** every path that creates an account member also sets `memberId` on that email's rows in all four per-user tables. Re-adding an existing agent member repairs its row.
- **Removal:** removing an account member also deletes their agent memberships, chat watches, push subscriptions and notification prefs in the same transaction. Re-adding starts fresh.
- **Consumer:** shipwright notification prefs move to `memberId`. Writes go through the package's prefs service, which handles the email column; the sweeper still reads all rows but keys them by `memberId`. The needed services are importable from the already pinned `@app-vitals/agent-admin`, so no release gate.
- **Prod cleanup:** a person reruns the memberId backfill and verification after deploy. ACM-5.1 waits for it.

### Tasks
| Task | Repo | Title | Depends on | HITL |
|---|---|---|---|---|
| ACM-9.1 | agent | fix: ensure an account member exists when adding an agent member | 7.1 | |
| ACM-9.2 | agent | fix: create the account member record when a platform admin signs in | 9.1 | |
| ACM-9.3 | agent | fix: removing an account member removes their access and notification data | 9.1 | |
| ACM-9.4 | shipwright | refactor: notification prefs read and write by memberId | 9.1, 9.2 | |
| ACM-9.5 | agent | chore: rerun the memberId backfill on prod and verify | 9.1-9.4 | HITL |

Existing task: ACM-5.1 also depends on ACM-9.5.

### Dependency Map
```
ACM-7.1 ─ ACM-9.1 ─┬─ ACM-9.2 ─ ACM-9.4 ─┐
                   ├─ ACM-9.3 ───────────┴─ ACM-9.5 (HITL) ─ ACM-5.1
ACM-3.3 ───────────────────────────────────────────────────── ACM-5.1
```

### Breaking Change Safety
- 9.1 to 9.4 change behavior without removing exports, columns or response fields. Exported types and dependency objects only gain optional members. Safe to deploy standalone.
- 9.3 deletes data on removal. This is intentional: removal now revokes everything.
- ACM-5.1 stays after 9.5, which confirms the deployed versions, because a dependency is satisfied at merge and the column drops cannot be undone.

### Decision Log
- Auto-create on agent member add, chosen over rejecting the add.
- Platform admins get a record at sign-in, chosen over an error at notification setup.
- Removal deletes related rows, chosen over keeping and reconnecting them.

## Pass 5 - 2026-11-28 - account roles and authorization (ACM-7.x)

Moved from `planning/account-members/AUTHZ-PLAN.md` in `app-vitals/agent` (PR #344). It was planned before pass 3 and is appended here because earlier passes are never rewritten. The text describes the code as it was when planned.

Follow-up to passes 1 and 2. ACM-1.x to ACM-6.x move per-user and owner data from email keys to principal ids. This plan adds role-aware authorization on top: who sees and does what.

### Target model

| Role | Sees | Can do |
|---|---|---|
| Admin (platform allowlist) | everything, across all accounts | everything |
| Owner (`AccountMember.role = owner`) | everything in their account | manage the account: Settings, Templates, Slack config token, create agents |
| Member (`AccountMember.role = member`) | only what is tied to the agents they are `AgentMember`s of | use those agents (Chat), see Notifications. No agent creation, no Account page. |

Agent access is already repo-based: the task store resolves an agent token's
repos from the agents service (`Agent.repos`) and scopes every list route by it,
failing closed to no repos. A member is the union of their agents' repos. Agents
are scoped to themselves; members see across all their agents.

### Current state (audited when planned)

- Caller scope (`admin/src/caller-scope.ts`): with the self-serve flag on, an
  account contributes all its agents to any member of it, owner or not. With
  the flag off, non-admins are `AgentMember`-only (member behavior already).
- Settings nav has only `adminOnly`; nothing reads `AccountMember.role`. The
  Settings toolbar entry shows for any account member. Slack config token and
  the Account page mutations already enforce owner; Templates routes accept any
  account member.
- Agent creation (UI and JSON API) checks that the caller has an account, not
  their role.
- Task, PR and session views (`taskStoreViewScope`): `all` / `account` / `none`,
  no role, no repo narrowing. Non-admins get `none` while the flag is off.
- The task store scopes agent tokens by repo; admin tokens are unrestricted
  unless `?accountId=` is passed. There is no admin-token `?repos=` narrowing.
- Notifications (`/admin/settings/notifications`, shipwright) returns 403 to
  non-admins.
- Chat routes use `requireAuth`; per-handler agent scoping is not yet audited.

### Design

1. **Role and scope (agent).** Add a viewer-role resolver (`admin` | `owner` |
   `member`). Account agents contribute to scope for owners only; members are
   `AgentMember`-only regardless of the flag. Types gain optional members only.
2. **Settings (agent).** `ownerOnly` on `SettingsNavItem`, applied in the
   per-request viewer-resolved nav so extension pages get the filtered nav
   unchanged. Settings landing picks the first item visible to the role.
   Templates routes require owner (mirroring the Slack config token). The
   Account page is hidden from members.
3. **Agent creation (agent).** UI and JSON API require owner or admin; owners
   create only in their own account (already stamped from scope).
4. **Chat (agent).** Audit every `/admin/chat/:agentId/...` handler: members
   reach threads only on their agents, owners on their account's agents.
5. **Views (shipwright).** The admin service resolves a member's repo set (union
   of `Agent.repos` over their agents; empty on failure) and passes it to the
   task store via a new admin-token `?repos=` narrowing that reuses the existing
   `repos` scope. Owners use the existing account filter. Sessions have no repo
   column: a session is visible when its tasks' repos are in the set (confirm
   the sessions list routes go through the same scope).
6. **Notifications (shipwright).** Open to any signed-in user for their own
   prefs.

Out of scope, decided separately: enabling the self-serve flag and setting
`Agent.accountId` on existing agents.

### Breaking-change and deploy safety

All changes tighten non-admin behavior or add optional members; no export is
removed or renamed. Producer changes in `app-vitals/agent` are additive for
consumers (`@app-vitals/agent-admin` types gain optional members only). The
shipwright tasks wait on a release gate for the released package version.
Owner-path behavior cannot be exercised in a deployment with the self-serve flag
off, so it is covered by integration tests and verified at the flag decision.

### Tasks

| Task | Repo | Depends on | Notes |
|---|---|---|---|
| ACM-7.1 feat: viewer role and role-aware caller scope | agent | none | |
| ACM-7.2 feat: ownerOnly Settings nav, Templates owner-only, Account page hidden from members | agent | 7.1 | |
| ACM-7.3 feat: agent creation requires owner or admin | agent | 7.1 | |
| ACM-7.4 feat: scope Chat routes to the caller's agents | agent | 7.1 | |
| ACM-7.5 feat: member repo-scope resolver (agent ids to repos) | agent | 7.1 | |
| ACM-7.6 feat: admin-token `?repos=` narrowing on tasks, PRs, sessions | shipwright | none | |
| ACM-7.7 chore: wait for `@app-vitals/agent-admin` with 7.1 and 7.5 in shipwright | shipwright | 7.1, 7.5 | release gate |
| ACM-7.8 feat: Notifications for members; role-scoped Tasks, PRs, Sessions, Queue and Activity | shipwright | 7.6, 7.7 | |
| ACM-7.9 chore: verify admin, owner and member behavior | agent | 7.2, 7.3, 7.4, 7.8 | HITL |

```
[START]
  ├─ ACM-7.1 (no deps)
  │     ├─ ACM-7.2, ACM-7.3, ACM-7.4
  │     └─ ACM-7.5
  │           └─ ACM-7.7 (needs 7.1, 7.5)
  └─ ACM-7.6 (no deps)
        └─ ACM-7.8 (needs 7.6, 7.7)
              └─ ACM-7.9 (needs 7.2, 7.3, 7.4, 7.8)
```

Every task is safe to deploy standalone: yes.

### Decisions

- Session visibility for members is derived from their tasks' repos, not from
  claimed-by or assignment.
- Role checks do not depend on the self-serve flag; account-wide scope for
  owners still does.

## Pass 6 - 2026-11-29 - consolidate the ready HITL tasks into ACM-10.1

Requested by Dan: three HITL tasks were each ready for a human to act on and tended to duplicate setup work, so they are merged into one task. No new spec and no code change; this pass only restructures the task queue.

### Design

- **ACM-10.1** (HITL, `app-vitals/shipwright`) replaces **ACM-7.9** (role verification), **ACM-8.5** (session owner backfill on prod) and **ACM-9.5** (memberId backfill on prod). Each original task's steps, prerequisites and acceptance criteria are kept as Parts A, B and C.
- **ACM-7.9, ACM-8.5 and ACM-9.5 are cancelled**, after their dependents were re-pointed.
- **ACM-8.7** is not merged: it depends on ACM-8.6, which depends on the session owner backfill, so it cannot be done in the same sitting. It stays the final gate before ACM-5.2.

### Dependency changes

| Task | Before | After |
|------|--------|-------|
| ACM-5.1 | ACM-9.5 | ACM-10.1 |
| ACM-5.2 | ACM-8.5 | ACM-10.1 |
| ACM-8.6 | ACM-8.5 | ACM-10.1 |
| ACM-10.1 | n/a | ACM-7.2, 7.3, 7.4, 7.8, 8.1, 9.1, 9.2, 9.3, 9.4 (all satisfied) |

### Decision Log

- Which tasks to merge: defaulted to the three with all dependencies satisfied (ACM-7.9, 8.5, 9.5); ACM-8.7 excluded because ACM-8.6 is still pending.
- Side effect accepted: ACM-8.6 now also waits on Parts A and C (role verification, memberId backfill), not only the session owner backfill. Split Part B back out if 8.6 needs to move sooner.

### Tasks

| Task | Repo | HITL | Depends on |
|------|------|------|------------|
| ACM-10.1 | app-vitals/shipwright | yes | satisfied |

Safe to deploy standalone: yes (no code changes).

## Pass 7 - 2026-11-30 - consumer compat for ACM-5.1 and the patch blocking gap

**Problem.** app-vitals/agent PR #369 (ACM-5.1) is approved but cannot merge: the required `shipwright consumer compat` check fails. Earlier passes said ACM-5.1 needed no shipwright change. Shipwright production code does not query the dropped columns, but its migration guard, 7 test files and (outside the check's coverage) the real browser test seed need to change first.

A second gap: `patch` judged the failure as not fixable from that PR, saved a rejected `ci:` finding and stopped. Neither the task nor the PR record showed blocked, although the PR could not move.

### Design

- **Compatibility (ACM-11.1).** Allow the one migration in `REVIEWED_REMOVALS`; make fixtures and the e2e seed work with both the pinned package and the PR #369 build; retire the one sweeper test whose row the new schema forbids. Verify against the PR build, including integration and browser tests, which the compat check does not run.
- **Patch blocking (ACM-11.2).** A failure on the base branch keeps the `main_red` block. A cause outside the PR's repo blocks right away. A possibly intermittent failure gets one rerun, then blocks if it fails again. These blocks replace the saved `ci:` rejection.
- **Resuming PR #369.** ACM-5.1 is blocked by hand. After ACM-11.1 merges, a person reruns the compat check on PR #369 and then unblocks ACM-5.1. Neither the merge nor the dependency does this.

### Tasks

| Task | Repo | Title | Depends on | HITL |
|------|------|-------|------------|------|
| ACM-11.1 | app-vitals/shipwright | test: make shipwright compatible with dropping per-user email columns | none | no |
| ACM-11.2 | app-vitals/shipwright | fix: block PRs that patch cannot fix and retry possible intermittent CI failures once | none | no |

Existing task: ACM-5.1 also depends on ACM-11.1.

```
[START]
  ├─ ACM-11.1 consumer compat (no deps)
  │     └─ ACM-5.1 drop email keys (agent, PR #369, blocked until the check is rerun)
  └─ ACM-11.2 patch blocking (no deps)
```

### Breaking-change safety

- ACM-11.1: safe to deploy standalone: yes (tests and test seed only; works with the current package).
- ACM-11.2: safe to deploy standalone: yes. Existing saved `ci:` findings keep working.

### Decision Log

- Patch behaviour: block on base-branch or out-of-repo failures; retry possibly intermittent ones once before blocking.
- Resume path: block ACM-5.1 now rather than add a human task.
- ACM-5.1 dependency on ACM-11.1: added to record the order.
- Both tasks stay in this session; the patch fix was found while shipping ACM-5.1.
