<!-- shipwright: session=system-crons-per-account repos=app-vitals/shipwright spec=0001 -->
# System Crons Per Account — Product Specification

**Date**: 2026-12-02
**Revised**: 2026-12-09
**Session**: system-crons-per-account
**Repos**: app-vitals/shipwright
**Status**: Draft

## Overview

System crons (docs-freshness, test-readiness, agent-readiness, the patrols and any custom
cron) become per account. Every account has its own on/off switch and repo selection for
each built-in cron, and its own custom crons. No action enables a cron for more than one
account. Platform admins manage any account; account owners manage their own.

## Revision 2026-12-09

The spec was checked against `main` one week after it was written. What changed:

- **Built-in schedules and templates are platform-owned.** Since the first draft, the name,
  schedule, timezone and both templates of a built-in cron became read-only in the API and
  on the settings page, and timezone is always `UTC`. The first draft's per-account
  overrides for those fields, "reset to default", and the override-preserving migration are
  removed. An account that wants a different schedule or template creates a custom cron.
- **The settings page already shows one account at a time**, chosen with the shared navbar
  account selector, and its cron and recent-run reads already pass the account. Feature 4 is
  reduced to what is still missing.
- **Seeding names its account explicitly**: the standalone account when the store is
  configured with one, otherwise `default`. Where the first draft said "`default`", this
  revision says "the bootstrap account" and means that rule.
- **Write-account selection (`422` with no resolvable account) already exists** for cron
  creation. Feature 2 extends it to the by-id calls.
- **Agent tokens can read crons**, limited to their own account and repo scope. The first
  draft said every route was admin-only.
- **Scheduler behaviour that shipped and must be kept**: only the latest missed slot fires;
  a repo with an open scan task from the same cron is skipped; cron tasks are kind `command`.
- **Metrics already resolve and validate the caller's account** and pass it to the task
  store. Feature 6 is reduced to attributing rows by account.
- The admin copy of the default-account constant was removed; the remaining one is
  `task-store/src/default-account.ts`.

## Problem Statement

Built-in system crons are inserted at boot into one account only (the bootstrap account), a
cron's id is unique across the whole store, and a cron's account cannot be changed. Three
failures follow:

- On a deployment whose agents live in a named account, the built-in crons file their tasks
  into the bootstrap account, where no agent can see them. The tasks sit in the board's
  Queued column indefinitely.
- On a deployment with several accounts, only the bootstrap account ever receives cron
  tasks. The other accounts get no docs-freshness, test-readiness or patrol work at all, and
  the only workaround is to create a copy of each cron under a new id through the API.
- The settings page, now filtered to the selected account, shows "No system crons are
  defined for this account." for every account except the bootstrap one, with no way to add
  them.

## Users & Context

- **Platform admin**: operates the deployment. Needs to see and manage each account's crons
  and to repair a deployment whose crons are enabled in an account with no agents.
- **Account owner**: owns one account. Needs to decide which crons run for the account's
  repos without asking a platform admin and without affecting any other account.
- **Agents**: work the tasks crons file. They only see tasks in their own account, so a
  cron's tasks must land in the account whose agents cover the repo.

---

## Features

### Feature 1: Per-account cron identity and settings

**Priority**: High
**Description**: A cron is identified by account plus cron id. Each account stores its own
state for a cron; a built-in cron's definition lives in code and is the same for every
account.

**User Stories**:
- As an account owner, I want my account's cron settings to be independent so that another
  account's changes never alter what runs for my repos.
- As a platform admin, I want release updates to built-in schedules and templates to reach
  every account without a per-account step.

**Requirements**:
- Cron identity is `(accountId, id)`. The same id may exist in several accounts.
- For a built-in cron (an id in `DEFAULT_SYSTEM_CRONS`), an account stores only `enabled`,
  `enabledAt`, `repoScope` and `repos`. Its `name`, `schedule`, `timezone`, `titleTemplate`
  and `descriptionTemplate` always come from `DEFAULT_SYSTEM_CRONS` and are never read from
  a stored row. Combining the two is one pure function.
- An account with no stored row for a built-in cron has that cron, disabled, scope `all`.
  No per-account seeding step and no account list in the task store are required.
- A custom cron (an id that is not a built-in) belongs to exactly one account and stores all
  of its fields. Its timezone is always `UTC`.
- Triggers are unique on `(accountId, cronId, scheduledFor)`.
- Migration: existing rows keep their account, enabled state, `enabledAt`, repo selection
  and trigger history.
- No migration step enables a cron in any account where it was not already enabled.
- The boot-time reconcile of built-in rows is removed; nothing is inserted at boot.

**Acceptance Criteria**:
- [ ] Two accounts can each hold a cron with the same id, with different `enabled` and repo selection, verified by an integration test against a real database
- [ ] Changing a built-in's schedule or template in code changes the value every account reads, including an account with a stored row for that cron (unit test on the resolver)
- [ ] Listing crons for an account that has no stored rows returns every built-in, disabled, scope `all`, with the code-defined values
- [ ] After the migration runs on a database with enabled crons in one account, those crons have the same enabled state, `enabledAt`, repo selection and trigger rows as before (migration integration test)
- [ ] After the migration, every account other than the ones that already had rows reports all built-ins as disabled
- [ ] Recording a trigger for the same cron id and slot in two different accounts succeeds; recording it twice in one account is rejected
- [ ] Booting the task store against an empty database inserts no cron rows

**Technical Considerations**: `SystemCronDefinition.id` is the primary key today and
`SystemCronTrigger` has a foreign key to it alone and is unique on `(cronId, scheduledFor)`;
all three change. `reconcileDefaults(accountId)` and its call in `main.ts` are replaced by
resolution at read time. `findScoped` looks a cron up by id and then checks the account; it
must look up by account plus id and fall back to the built-in. The per-cron advisory lock in
`fire` hashes the cron id alone and the open-scan-task check matches on `originRef` alone;
both must include the account. `ownerRunning` in the readiness summary already keys on
account plus id but reads the stored row and must use the resolved value, so a built-in with
no row reads as disabled. The generated OpenAPI types and the `check-admin-spec-and-types`
CI step must be regenerated. Follow the existing migration test pattern.

**Source Map**:
- `app-vitals/shipwright`: `task-store/prisma/schema.prisma` — composite identity, trigger unique and foreign key
- `app-vitals/shipwright`: `task-store/src/system-cron-service.ts` — resolver, account-plus-id reads and writes, removal of `reconcileDefaults`
- `app-vitals/shipwright`: `task-store/src/main.ts` — boot no longer reconciles built-ins into the bootstrap account
- `app-vitals/shipwright`: `task-store/src/readiness-summary-service.ts` — read resolved settings
- `app-vitals/shipwright`: `task-store/src/system-cron-service.integration.test.ts` — per-account cases
- `app-vitals/shipwright`: `task-store/src/system-cron-origin-backfill-migration.integration.test.ts` — pattern for the migration test
- `app-vitals/shipwright`: `docs/task-store.md` — "System crons" and "Account scope" sections

**Testing Strategy**: Layer: integration — schema, migration and service behaviour need a real database; the resolver itself is covered at unit level.

---

### Feature 2: Account-scoped cron API

**Priority**: High
**Description**: Every cron API call acts on one account's cron. There is no call that
enables, disables or edits a cron across accounts.

**User Stories**:
- As a platform admin, I want every write to name its account so that I cannot change
  another account's crons by accident.

**Requirements**:
- `GET /system-crons?accountId=` returns that account's resolved crons (every built-in plus
  the account's custom crons). Without `accountId`, an admin token receives the resolved
  crons of every account that has at least one stored row, each labelled with its
  `accountId`; this read is the only cross-account operation.
- Agent-token reads keep today's rule: the token's own account, narrowed to its repo scope.
- Update, enable, disable, delete, fire, last-trigger and trigger-history calls act on one
  `(accountId, id)`. Create already does.
- The account for an admin-token call is chosen the way cron creation chooses it today:
  `accountId` when given; otherwise the deployment's only account when there is exactly one;
  otherwise the call is rejected with `422`. A call never falls back to the bootstrap
  account silently. Today the by-id calls treat a missing `accountId` as "any account";
  that stops.
- `PATCH` rules are unchanged: a built-in accepts only `repoScope` and `repos` (`422`
  naming any other field); a custom cron accepts `name`, `schedule`, both templates,
  `repoScope` and `repos`.
- Enabling, disabling or scoping a built-in for an account with no stored row creates that
  account's row.
- `DELETE` is new and allowed for custom crons only; it removes the cron and its trigger
  history and leaves filed tasks untouched. Deleting a built-in returns `409`.
- Creating a custom cron whose id is a built-in id returns `409`.
- Enabling stamps `enabledAt` for that account, so no backlog fires.
- Each resolved cron reports whether it is built-in.

**Acceptance Criteria**:
- [ ] `POST /system-crons/{id}/enable?accountId=A` enables the cron for account A and a following `GET /system-crons?accountId=B` shows it disabled for B (smoke test)
- [ ] An admin-token enable, disable, patch, fire, last-trigger or triggers call without `accountId` on a deployment with more than one account returns `422` and changes nothing
- [ ] The same calls without `accountId` on a single-account deployment act on that account
- [ ] Enabling a built-in in an account with no stored row returns it enabled with a fresh `enabledAt`, and the same built-in stays disabled in another account
- [ ] `PATCH` with `schedule` on a built-in still returns `422`
- [ ] `DELETE` on a built-in returns `409`; `DELETE` on a custom cron returns success and its triggers are gone
- [ ] `POST /system-crons` with a built-in id returns `409`
- [ ] An agent token lists only its own account's crons
- [ ] `openapi.json` and the generated admin types are regenerated and the spec-and-types check passes

**Technical Considerations**: Write routes stay admin-token only; owner access is enforced
by the admin UI (Feature 4), which proxies with the admin token. `resolveWriteAccountId` is
already used by the create route; reuse it for the rest. Every caller of the by-id routes
(the scheduler's HTTP store, the admin fetchers, the metrics client) must send the account.

**Source Map**:
- `app-vitals/shipwright`: `task-store/src/routes/system-crons.ts` — account on every route, delete
- `app-vitals/shipwright`: `task-store/src/openapi-schemas.ts` — request and response schemas
- `app-vitals/shipwright`: `task-store/openapi.json` — regenerated
- `app-vitals/shipwright`: `admin/src/coding/task-store-types.ts` — regenerated
- `app-vitals/shipwright`: `task-store/src/account-lookup.ts` — reused for write-account selection
- `app-vitals/shipwright`: `task-store/src/routes/system-crons.smoke.test.ts` — route contracts
- `app-vitals/shipwright`: `docs/mcp-tools.md` — regenerated if the tool allowlist covers these routes

**Testing Strategy**: Layer: smoke — HTTP route contracts exercised in-process.

---

### Feature 3: Per-account scheduling with agent coverage

**Priority**: High
**Description**: The scheduler fires each account's enabled crons into that account, only
for repos that an agent in the account can work, with task ids that cannot collide across
accounts.

**User Stories**:
- As an account owner, I want cron tasks filed only for repos my agents cover so that
  nothing piles up in Queued.

**Requirements**:
- Each tick evaluates every account's enabled crons using their resolved schedule. The
  baseline is `max(last trigger, enabledAt)` for that account's cron, and only the latest
  due slot fires, as today.
- The scheduler sends the cron's account on its last-trigger and fire calls.
- The repo set for a fire is: the account's repo listing, narrowed by the cron's repo scope,
  narrowed to repos covered by at least one agent in that account whose loop is enabled.
- A due slot is always claimed, even when the narrowed repo set is empty, so that agents
  appearing later do not cause a backlog to fire.
- Tasks land in the cron's account.
- The open-scan-task skip is per account: a repo is skipped only when the same cron has an
  open scan task for it in the same account.
- Task id: unchanged for the bootstrap account (`SC-{cronId}-{slot}-{owner}-{repo}`); for
  any other account the account id is included
  (`SC-{cronId}-{slot}-{accountId}-{owner}-{repo}`). The branch name follows the task id.
- `originRef` stays the cron id; anything that joins on it also joins on account.
- A failure for one account (listing, coverage, fire) is logged with the account id and does
  not stop other accounts in the same tick.

**Acceptance Criteria**:
- [ ] With the same cron enabled in accounts A and B that both cover the same repo, one tick files one task in each account with distinct ids and neither fire fails (integration test)
- [ ] A cron enabled in an account with no loop-enabled agent files no tasks and records the slot as triggered
- [ ] A repo covered only by an agent whose loop is disabled gets no task; a repo covered by a loop-enabled agent in the same account gets one
- [ ] A cron enabled only in account A files no task in any other account
- [ ] An open scan task for a repo in account A does not stop the same cron filing a task for that repo in account B
- [ ] Task ids filed for the bootstrap account match the pre-change format exactly
- [ ] An error listing repos for account A does not prevent account B's due crons from firing in the same tick (unit test)

**Technical Considerations**: The scheduler has no agent access today; the pass that builds
it can supply the agent service. `buildEligibilityIndex` already maps repos to loop-enabled
agents and needs filtering by account first. One repo may belong to more than one account;
do not assume exclusivity. Task ids are unique case-insensitively across the store. An
account with no lookup App of its own falls back to the deployment-wide App and may list
repos outside the account; the coverage narrowing is what keeps those out. The scheduler
already groups due crons by account and tolerates a failed listing per account; the fire
call is what still lacks per-account isolation. The task store knows its bootstrap account
(`accountConfig.accountId ?? DEFAULT_ACCOUNT_ID` in `main.ts`).

**Source Map**:
- `app-vitals/shipwright`: `admin/src/coding/system-cron-scheduler.ts` — account on store calls, coverage narrowing, error isolation
- `app-vitals/shipwright`: `admin/src/coding/coding-admin-extension.ts` — pass agent data into the scheduler
- `app-vitals/shipwright`: `admin/src/coding/agent-work-queue-merge.ts` — reuse `buildEligibilityIndex`
- `app-vitals/shipwright`: `admin/src/coding/shipwright-loop-jobs.ts` — loop enabled state per agent
- `app-vitals/shipwright`: `task-store/src/system-cron-service.ts` — fire in account, per-account open-task check and lock, task id scheme
- `app-vitals/shipwright`: `task-store/src/system-cron-template.ts` — task id with account, branch name from task id
- `app-vitals/shipwright`: `task-store/src/system-cron-scheduler.integration.test.ts` — two-account cases
- `app-vitals/shipwright`: `admin/src/coding/system-cron-scheduler.unit.test.ts` — coverage and isolation cases

**Testing Strategy**: Layer: integration — scheduler against the real task-store app with injected repo listing and agent data; coverage narrowing and error isolation at unit level.

---

### Feature 4: Settings page for owners, with coverage warnings

**Priority**: High
**Description**: The system-crons settings page already shows one account at a time for
platform admins. It becomes reachable by account owners, lists every built-in for every
account, and warns when an enabled cron has nobody to do its work.

**User Stories**:
- As a platform admin, I want every account's page to list the built-in crons so that I can
  enable them there.
- As an account owner, I want to turn crons on and off and choose their repos for my account.
- As either, I want to see when an enabled cron has nobody to do its work.

**Requirements**:
- Already in place and kept: platform admins pick the account with the navbar account
  selector; the page shows that account's crons; every action applies to that account only;
  each card names the account; recent runs are that account's only; built-in schedule and
  templates are shown read-only.
- Every account's page lists all built-in crons. The "No system crons are defined for this
  account." state no longer occurs for a real account.
- Account owners see the page without a selector, fixed to their own account. A requested
  account other than their own is ignored. This works whether or not self-serve accounts are
  switched on.
- Account members who are not owners, and users with no account, cannot reach the page and
  do not see it in settings navigation.
- Each card shows whether the cron is built-in or custom.
- Warnings on an enabled cron: the account has no loop-enabled agent; or specific repos in
  the cron's scope are not covered by any loop-enabled agent in the account (the repos are
  listed).
- There is no control that enables or disables a cron for more than one account.

**Acceptance Criteria**:
- [ ] A platform admin viewing an account with no stored cron rows sees every built-in, disabled, and enabling one sends a request for that account only; another account's card for the same cron still shows it disabled (smoke test)
- [ ] An account owner loading the page with another account's id in the URL sees their own account's crons
- [ ] An account owner can enable, disable and save the repo scope of a cron in their own account
- [ ] An account member who is not an owner receives 404 for the page and its actions, and the nav item is absent
- [ ] An enabled cron in an account with no loop-enabled agent renders the no-agents warning
- [ ] An enabled cron whose scope includes an uncovered repo renders a warning naming that repo
- [ ] Each card renders a built-in or custom marker

**Technical Considerations**: The page guards every route with a local platform-admin check
and resolves its account with `resolveRequestAccount` using a fixed all-accounts scope.
Replace the guard with `resolveRoleViewScope`, as the Tasks, PRs and Sessions views do, and
pass its result as the scope; `account` scope fixes the account. `listAccounts` is already
wired into the coding extension. Server-rendered page; follow the existing form helpers and
the help-tooltip standard for any new control.

**Source Map**:
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-system-crons.ts` — owner scope, built-in marker, warnings, empty state
- `app-vitals/shipwright`: `admin/src/coding/coding-settings-nav.ts` — nav visible to owners
- `app-vitals/shipwright`: `admin/src/coding/view-scope.ts` — reused scope resolution
- `app-vitals/shipwright`: `admin/src/coding/task-store-fetchers.ts` — account on every cron call
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-system-crons.smoke.test.ts` — admin and owner cases
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-account-scope.smoke.test.ts` — owner-scope precedent
- `app-vitals/shipwright`: `docs/agent-web-ui.md` — page description

**Testing Strategy**: Layer: smoke — server-rendered routes exercised in-process with admin, owner, member and no-account callers.

---

### Feature 5: Custom crons in the settings page

**Priority**: Medium
**Description**: Admins and owners create, edit and delete an account's custom crons from
the settings page instead of the API.

**User Stories**:
- As an account owner, I want to add a cron for automation specific to my repos, or a
  variant of a built-in on a different schedule.

**Requirements**:
- Create form: id, name, schedule, title template, description template, repo scope and
  repos. Timezone is not on the form; it is always `UTC`. The cron is created disabled in
  the page's account.
- Validation errors (invalid schedule, id already used in this account, id of a built-in,
  empty templates) are shown on the form and nothing is saved.
- Edit uses the same fields except id.
- Delete asks for confirmation and removes the cron and its trigger history; tasks already
  filed stay.
- Built-in crons have no edit control for name, schedule or templates and no delete control.

**Acceptance Criteria**:
- [ ] Submitting a valid create form adds a disabled custom cron to the page's account only (smoke test)
- [ ] Submitting an id that matches a built-in shows an error and creates nothing
- [ ] Submitting an invalid cron expression shows an error and creates nothing
- [ ] The same custom id can be created in two accounts independently
- [ ] Editing a custom cron's schedule changes the schedule shown on its card
- [ ] Deleting a custom cron removes its card; tasks it filed earlier are still returned by the task list
- [ ] A built-in cron's card has no delete control

**Technical Considerations**: Reuse the schedule validation already used by the scheduler.
Custom cron ids appear in task ids, so the id rule must match what task ids allow. The
form module validates only the repo scope today; its template validation was removed when
built-in templates became read-only and is needed again for custom crons.

**Source Map**:
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-system-crons.ts` — create, edit, delete routes and forms
- `app-vitals/shipwright`: `admin/src/coding/system-cron-form.ts` — form parsing and validation
- `app-vitals/shipwright`: `admin/src/coding/system-cron-schedule.ts` — schedule validation
- `app-vitals/shipwright`: `admin/src/coding/task-store-fetchers.ts` — create, update and delete calls
- `app-vitals/shipwright`: `docs/extending.md` — custom crons section

**Testing Strategy**: Layer: smoke — form routes in-process; form parsing at unit level.

---

### Feature 6: Metrics by account

**Priority**: Medium
**Description**: System-cron metrics attribute work per account, so one cron id used by two
accounts shows as two rows.

**User Stories**:
- As a platform admin, I want cron work metrics per account so that one account's crons are
  not mixed with another's.

**Requirements**:
- Already in place and kept: the metrics service resolves the caller's allowed accounts,
  validates `accountId`, and passes it to the task store.
- Cron tasks are attributed to a cron by `(accountId, originRef)`, never by id alone.
- Each `/metrics/system-crons` row carries its `accountId`.
- The dashboard's system-cron view shows the account for each row when the rows span more
  than one account.
- A cron id that exists in two accounts appears as two rows with separate counts.

**Acceptance Criteria**:
- [ ] With the same cron id active in two accounts and no account selected, the endpoint returns two rows whose task counts sum to the total and match each account's tasks (integration test)
- [ ] `?accountId=A` returns only account A's rows
- [ ] The dashboard renders the account on each row when rows span two accounts and omits it when they span one (smoke test)
- [ ] The row schema documents `accountId`

**Technical Considerations**: The bucket key is the cron id alone today. The response's
`meta.accountId` already reports the requested scope; rows do not carry an account.

**Source Map**:
- `app-vitals/shipwright`: `metrics/src/schemas.ts` — row schema
- `app-vitals/shipwright`: `metrics/src/providers/task-store-provider.ts` — attribution by account plus id
- `app-vitals/shipwright`: `metrics/src/lib/task-store-client.ts` — account on by-id cron calls
- `app-vitals/shipwright`: `metrics/src/lib/system-cron-buckets.ts` — bucket key
- `app-vitals/shipwright`: `metrics/src/dashboard/dashboard-page.ts` — account on rows
- `app-vitals/shipwright`: `metrics/src/dashboard/app.js` — row rendering
- `app-vitals/shipwright`: `docs/metrics.md` — endpoint reference

**Testing Strategy**: Layer: integration — provider against recorded task-store fixtures; endpoint and dashboard at smoke level.

---

### Feature 7: Move tool updates repo selections

**Priority**: Medium
**Description**: Moving a repo's task data between accounts no longer refuses because a
cron names the repo; the tool updates the affected repo selections instead.

**User Stories**:
- As a platform admin, I want to move a repo between accounts without editing cron repo
  lists by hand first.

**Requirements**:
- When a moved repo is in a source-account cron's selected list, the tool removes it from
  that list.
- When the target account has a stored row for the same cron id with a selected list, the
  tool adds the repo to it. It does not create, enable or otherwise change crons in the
  target account.
- Cron settings and trigger history stay with their account.
- Preview lists every selection change. The receipt records them and reverse restores them.
- A cron whose selected list becomes empty stays enabled and is reported in the output.

**Acceptance Criteria**:
- [ ] Preview for a repo named in a source-account selected list reports the removal and does not refuse (unit test)
- [ ] After apply, the source list no longer contains the repo and a matching target-account selected list contains it (integration test)
- [ ] After apply, no cron's `enabled` value has changed in either account and no cron row was created
- [ ] Reverse with the receipt restores both lists exactly
- [ ] The tool's table-coverage test passes with the changed schema

**Technical Considerations**: The tool keeps a list of account-scoped tables and a unit test
checks it against the schema. The receipt format has a kind check; selection changes need a
new receipt entry kind that older receipts do not contain.

**Source Map**:
- `app-vitals/shipwright`: `task-store/src/task-data-move.ts` — selection updates, receipt, reverse
- `app-vitals/shipwright`: `task-store/src/task-data-move.unit.test.ts` — preview and table coverage
- `app-vitals/shipwright`: `task-store/src/task-data-move.integration.test.ts` — apply and reverse
- `app-vitals/shipwright`: `docs/task-data-move.md` — refusals and behaviour

**Testing Strategy**: Layer: integration — apply and reverse against a real database; planning logic at unit level.

---

### Feature 8: Stranded-cron banner

**Priority**: Medium
**Description**: When crons are enabled in `default` on a deployment whose only account is a
named one, the settings page offers a one-click move into that account.

**User Stories**:
- As a platform admin, I want to repair crons that are filing tasks no agent can see, with
  one confirmation.

**Requirements**:
- The banner shows to platform admins only, when the deployment has exactly one account,
  that account is not `default`, and at least one cron is enabled in `default`.
- It names the crons and the target account. Nothing changes until the admin confirms.
- On confirm, for each enabled cron in `default`: a built-in is enabled in the target
  account with the same repo selection; a custom cron is created in the target account with
  the same fields and enabled. Then it is disabled in `default`. A cron the target account
  already has enabled, or a custom id it already holds, is skipped and listed as skipped.
- Running it twice changes nothing the second time.
- Trigger history and already-filed tasks are not moved.

**Acceptance Criteria**:
- [ ] The banner renders for a platform admin when one named account exists and `default` has an enabled cron, and not when two accounts exist (smoke test)
- [ ] The banner does not render for an account owner
- [ ] Confirming moves each listed cron: enabled in the target account with the same repo selection, and disabled in `default`
- [ ] A cron already enabled in the target account is left unchanged and reported as skipped
- [ ] Confirming a second time makes no writes
- [ ] The detection rule (one account, not `default`, enabled crons in `default`) is covered by a unit test

**Technical Considerations**: Only the admin service can count accounts; the task store
cannot. Enabling in the target stamps a new `enabledAt`, so no backlog fires. A standalone
store with a named account already reconciled its crons into that account, so it does not
show the banner. The admin service no longer has its own default-account constant.

**Source Map**:
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-system-crons.ts` — banner and confirm route
- `app-vitals/shipwright`: `admin/src/coding/coding-admin-extension.ts` — account list for detection
- `app-vitals/shipwright`: `task-store/src/default-account.ts` — default account id
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-system-crons.smoke.test.ts` — banner cases

**Testing Strategy**: Layer: smoke — banner and confirm route in-process; detection rule at unit level.

---

## Technical Constraints

- This repository is public. Plans, tasks, branches, commits, tests and fixtures use generic
  account and repo names only.
- No change to the agent platform packages (`@app-vitals/agent-*`); everything is built in
  this repository against the currently pinned versions.
- The task-store cron write routes stay admin-token only. Owner access is enforced in the
  admin UI. Agent-token reads keep their current account and repo-scope limits.
- Existing deployments must behave the same after upgrade until someone changes a setting:
  same crons enabled in the same accounts, same task ids for the bootstrap account.
- No write may fall back to the bootstrap account silently.
- Built-in schedules, templates and names stay platform-owned and read-only; timezone stays
  `UTC` for every cron.
- Shipped scheduler behaviour is kept: latest missed slot only, open-scan-task skip, kind
  `command` tasks.
- Tests land with the code at the layer named per feature. No `mock.module()`, no global
  overrides, time injected through a `Clock`.
- The aggregate coverage gate, generated OpenAPI types check and banned-strings scan must pass.
- Skill and command docs that reference cron ids must stay aligned with `DEFAULT_SYSTEM_CRONS`
  (the id-alignment content test).
- New or changed settings-page controls meet the admin help standard (tooltip and docs entry).

## Scope

**In Scope**:
- Per-account cron identity and state, code-defined built-ins resolved at read, and migration
- Account-scoped cron API with delete
- Per-account scheduling with agent-coverage narrowing and collision-free task ids
- Settings page for account owners, with every built-in listed and coverage warnings
- Custom cron create, edit and delete in the settings page
- System-cron metrics attributed by account
- Move tool updating repo selections
- Stranded-cron banner for single named-account deployments
- Documentation for each of the above

**Out of Scope**:
- Per-account schedule, timezone, name or template for built-in crons
- Agent-level crons (`shipwright-loop` and its phases) and specialty defaults, including the
  leak patrol
- Changes to the agent platform repository or its account, membership and GitHub App models
- Access for account members who are not owners
- Moving or re-homing tasks that crons have already filed in the wrong account
- Moving cron settings or trigger history between accounts with the move tool
- Any deployment-wide or multi-account enable, including "apply to all accounts"
- New built-in crons or changes to built-in schedules and templates
- A general account filter across the rest of the metrics dashboard

## Priorities & Sequence

1. Feature 1 (identity, state, migration) comes first; everything else depends on it.
2. Feature 2 (API) depends on 1.
3. Feature 3 (scheduler) depends on 1 and 2. The scheduler never runs against a
   half-migrated store because callers send the account first, then the store requires it,
   and enabling any cron in a second account is refused until account-scoped task ids and
   coverage narrowing have landed.
4. Feature 4 (settings page) depends on 2; its warnings reuse Feature 3's coverage helper.
5. Features 5 and 8 depend on 4.
6. Features 6 and 7 depend on 1 and 2 and can be built in parallel with 4.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| Per-account cron identity and settings | integration | Schema, migration and service behaviour need a real database; resolver is unit-tested |
| Account-scoped cron API | smoke | HTTP route contracts in-process |
| Per-account scheduling with agent coverage | integration | Scheduler against the real task-store app with injected listing and agent data |
| Settings page for owners, with coverage warnings | smoke | Server-rendered routes with admin, owner, member and no-account callers |
| Custom crons in the settings page | smoke | Form routes in-process; parsing unit-tested |
| Metrics by account | integration | Provider against recorded task-store fixtures; endpoint and dashboard at smoke |
| Move tool updates repo selections | integration | Apply and reverse against a real database |
| Stranded-cron banner | smoke | Banner and confirm route in-process; detection rule unit-tested |

## Resolved Decisions

- **What is per account**: For built-ins, on/off and repo selection. Custom crons are wholly per account. — Rationale: accounts must never affect each other, and built-in schedules and templates were made platform-owned and read-only after the first draft.
- **No global enable**: No call or control enables a cron for more than one account. — Rationale: stated product requirement.
- **Who manages**: Platform admins for any account; account owners for their own. Members cannot. — Rationale: owners should not need an admin; members enabling crons would spend the account's agent time.
- **Existing crons on upgrade**: The account that holds cron rows today keeps them unchanged; every other account starts with all built-ins disabled. — Rationale: no behaviour change on upgrade.
- **Built-in updates**: Every account reads a built-in's name, schedule and templates from code, so a release changes them everywhere at once. — Rationale: replaces the boot-time reconcile and needs no per-account step.
- **Customising a built-in**: Create a custom cron in the account. — Rationale: the rule the API already enforces.
- **Storage shape**: Built-in definitions in code plus a per-account row of state; no per-account seeding. — Rationale: removes the need for an account list in the task store.
- **No agents to do the work**: The scheduler skips repos no loop-enabled agent in the account covers, and the page warns. The slot is still claimed. — Rationale: nothing piles up in Queued and no backlog fires when agents arrive.
- **Same repo in two accounts**: Task ids and branches for accounts other than the bootstrap account include the account id; bootstrap-account ids are unchanged. — Rationale: prevents permanent fire collisions without renaming existing tasks.
- **Write-account selection**: `accountId` if given, else the only account, else `422`, on every cron call. — Rationale: matches admin-created tasks, plans, documents and cron creation.
- **Custom crons**: Created, edited and deleted in the settings page; delete removes trigger history and keeps filed tasks. — Rationale: the API-only path is why the incident workaround needed scripts.
- **Metrics**: System-cron rows are attributed by account. — Rationale: shared ids across accounts would otherwise double-count.
- **Move tool**: Updates repo selections and no longer refuses; does not move or create crons. — Rationale: crons belong to accounts, not repos; only selected lists refer to a repo.
- **Stranded crons**: One-click banner for platform admins instead of an automatic move on upgrade. — Rationale: no surprise changes, and safe while a deployment is still introducing accounts.
- **Platform dependency**: None; built in this repository only. — Rationale: the coding extension already receives caller scope and the account list.

## Success Criteria

- On a deployment with several accounts, each account can enable a built-in cron
  independently, and its tasks are filed in that account and claimed by that account's agents.
- Every account's settings page lists the built-in crons.
- On a deployment whose only account is a named one, a platform admin can move the stranded
  crons with one confirmation and the next scheduled run files tasks its agents pick up.
- An account owner can manage their account's crons without a platform admin and cannot see
  or change another account's.
- Upgrading an existing deployment changes no cron's enabled state and no bootstrap-account
  task id.
- No enabled cron files a task for a repo that no loop-enabled agent in its account covers.
- `task ci` and the repository's CI checks pass.
