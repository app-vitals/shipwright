# Agent Web UI

> Coding half. The platform half is the vendored snapshot [`docs/platform/agent-web-ui.md`](./platform/agent-web-ui.md), sourced from `app-vitals/agent`.

> The Shipwright agent's browser-facing surfaces — split out of
> [`docs/agent.md`](./agent.md) to keep that file under the docs size-governance
> threshold. Covers the admin chat UI, sessions list UI,
> public read-only task board, dev auto-login, PWA shell, and local-agent chat.
> See [`docs/agent.md`](./agent.md) for run modes, the runtime/admin CRUD APIs,
> and the Prisma data model.

---

## Sessions list UI (`admin-ui-sessions-list.ts`) — authenticated

Mounted at `/admin/sessions*`. **Requires authentication** — session cookie or bearer token (same auth as admin CRUD API). Renders a paginated list of sessions grouped by state (Waiting on you / Active / Closed), with query-based filtering and member-scoped visibility. Admins see all sessions; non-admin members see only sessions whose tasks all sit in the repositories of their agents (repo-only, ACM-7.8). When task-store access is unavailable, the page renders in degraded mode (empty sections + warning banner). Each row shows a single merged Session column — the title (falling back to the slug when untitled), with the slug shown underneath in small muted mono text only when it differs from the title — and resolves each session's `agentIds` to agent names (`agentService.listByIds`, raw id fallback when unmatched). Waiting since / Last activity timestamps render in the requesting user's timezone (SPT-1.2): the per-request `c.var.timezone` the platform resolves (saved `UserPrefs.timezone`, then the browser `tz` cookie, then `SHIPWRIGHT_ADMIN_TZ`), with the app's `timezone` dep (default `America/Los_Angeles`) used only when the platform provides none. Same pattern as every other coding admin page. The **Waiting on you** section adds a **Status** column (`waitingStatusBadge()` in `admin-ui-sessions-list.ts`): a red `Blocked` badge when any waiting task is `blocked` or any waiting PR is `pr_blocked`, otherwise a purple `HITL` badge. Blocked wins when a session has both; the column header carries the `sessions-waiting-status` help tooltip. Rows carry no Follow button; session follows are not toggled from this list.

| Method | Path | Auth | Description |
|---|---|---|---|

**Owner, documents and Mine / All (PLU-5.1):** Each list row also shows the session's **Owner**; the list carries no document information. A **Mine / All** switch above the filter form is kept in the URL as `?owner=`: `?owner=<email>` filters to that owner (the signed-in user's own email is "Mine"), `?owner=all` (or an empty value) shows everyone. With no `owner` param the page defaults to Mine when the signed-in user owns at least one session (decided by one `limit=1` `GET /sessions?owner=<email>` probe; a failed probe or unknown identity falls back to All), else All. The session detail page (`/admin/sessions/:id`) shows the owner and repos in its header and, when the session has documents, a **Documents** block (`#session-documents`) with exactly three columns: **Kind** (`spec` / `plan` badge), **Path** (repo-relative path as the link text) and **PR status** (a `merged` / `open` / `closed` badge from the document's derived `prState`; no badge when null). The path links to `https://github.com/{repo}/blob/main/{path}` when `prState` is `merged` or null, to the docs PR (`prUrl`, http(s) only) while it is `open`, and is plain text when `closed`. A session with no documents renders without the block. The session detail page also shows an **Assign to me** button (`#session-assign-to-me-btn`) whenever the signed-in user is not already the session's owner; it posts to `/admin/sessions/:slug/assign-to-me` (ACM-8.4), which sets the owner to the caller's email and redirects back with a flash. All of this comes from the task-store session record (`owner`, `homeRepo`, `repos`, `documents`) — rendering never calls GitHub. Helpers live in `admin/src/coding/session-documents.ts`.

**Visibility scoping (SESH-4.1, SSP-6.8):** The sessions list and detail routes use the same visibility logic, now including account-level scoping (SSP-6.8). Scope resolution order: **Platform admins** (`isAdmin=true`) see all sessions across all accounts; the navbar account selector (a toolbar slot from the coding extension, `account-selector.ts`; `?account=<id>`, with `all` meaning every account) narrows the list to one account. The choice is remembered in the `shipwright_account` cookie: an absent `?account=` falls back to the cookie (an unknown cookie value is ignored), and an explicit `?account=` overrides and rewrites it. Non-admins never see the selector or use the cookie; while owners and members are pinned to their own account and a mismatched `?account=` returns `403`. **Account owners** (via `callerScopeResolver`, regardless of the self-serve setting) see only their own account's sessions (no agent/repo overlap required — account membership alone grants access). **Members** (ACM-7.8) are read-only and repo-scoped: they see only sessions in their own account whose repos are all in their agents' repositories (agent assignment alone no longer grants access). A member with zero `AgentMember` rows sees an empty sessions list and receives `404` for any detail route. The visibility scope is computed once per request via `resolveVisibilityScope()` (in `admin-ui-sessions-list.ts`) and applied identically to both list and detail routes. The list route passes the resolved scope (including `accountId` for account users, or no account restriction for admins) to the task-store's `GET /sessions` call; the detail route derives the equivalent shape from the session's tasks via `deriveSessionVisibilityFromTasks()` (in `session-scope.ts`), which uses the same `claimedBy ?? assignee` precedence as `task-store/src/session-rollup.ts` — so a reassigned task's former assignee loses detail access at the same moment the session disappears from their list. For platform admins, the sessions list includes an Account column showing each session's `accountId`; account users and agent members see only their scope's sessions and no account column.

**Degraded mode:** When the task-store service is unavailable or `fetchTaskStoreSessions` is not configured, the sessions list page renders empty sections with a warning banner. The detail route behaves the same way — with no tasks fetched, the member scope check is skipped (it could only ever deny) and the page renders `200` with an empty task list plus the warning banner, rather than `404`ing members during a transient outage. The routes remain accessible and return `200` — callers are not redirected or rejected.

**Configuration:**

- Task-store connection is inherited from the agent's main config (`SHIPWRIGHT_TASK_STORE_URL` and `SHIPWRIGHT_TASK_STORE_TOKEN`). No additional env vars required for this route.

## System crons settings (`coding/admin-ui-system-crons.ts`)

Mounted at `/admin/settings/system-crons` (plus `POST .../:id`, `.../:id/enable` and `.../:id/disable`). Access follows the Tasks, PRs and Sessions views: the page resolves the caller with `resolveRoleViewScope` (`coding/view-scope.ts`) and passes nothing else to the account resolver.

- **Platform admins** keep the navbar account selector and view one account at a time (`?account=`, then the persisted cookie, then the first account by name). Write routes require `?account=`.
- **Account owners** see the page with no selector, fixed to their own account. A requested `?account=` other than their own is ignored, on the page and on every action, and the writes are applied to their account. This holds whether or not self-serve accounts are enabled.
- **Account members who are not owners, and users with no account**, get 404 for the page and every action route, and the Settings nav item (`ownerOnly` in `coding/coding-settings-nav.ts`) is not shown to them.

Every account's page lists all built-in crons (resolved from the platform list, disabled until the account enables or scopes one) plus the account's custom crons, so the old "No system crons are defined for this account" state no longer occurs for a real account. Each card carries a **Built-in** or **Custom** marker with its own help tooltip (`cron-built-in`, `cron-custom` in `coding/help-catalogue.ts`, glossary entries in `admin-console-glossary.mdx`). Enable, disable, repository-scope and max-open-tasks saves apply to the page's account only.

Each **enabled** card shows a coverage warning (`data-coverage-warning`) when no loop-enabled agent in the account will work it. It appears when the account has no loop-enabled agent at all (`no-agents`), or when some repositories in the cron's scope are not covered by a loop-enabled agent (`uncovered-repos`, listing each one). Coverage comes from `listAccountCoveredRepos` (`coding/agent-work-queue-merge.ts`), the same helper the scheduler uses. If that lookup fails, no warning is shown.

**Stranded crons banner.** When the deployment has exactly one account and it is not `default`, platform admins see a warning banner (`data-banner="stranded-crons"`, help entry `cron-stranded`) listing any crons enabled in the `default` account. No agent can see the tasks those crons file. The banner's **Move to {account}** button posts to `.../move-stranded?account=<id>`, which re-detects the set server-side (the request never names the crons) and moves each one into that account, enabling it there before disabling it in `default`. A second run finds nothing to do. Account owners do not see the banner, and the route returns 404 to anyone who is not a platform admin. See [agent-key-files.md](./agent-key-files.md) for `system-cron-stranded.ts`.

**Failing repositories.** A cron whose scan task is `blocked` for a repo is marked on its card with a **Failing (N)** badge and a "Failing repositories" list (`data-cron-failures`), one line per repo with the block reason and since when. The status is derived from the account's blocked `source: system-cron` tasks, so it is read-only and changes no task. A repo clears when its task leaves `blocked`, or when a later run for that repo finishes without failing. If the blocked-task read fails, no cron is marked and a warning appears (`data-failures-unavailable`). See [agent-key-files.md](./agent-key-files.md) for `system-cron-failures.ts`.

## Session visibility model (`session-scope.ts`)

`admin/src/coding/session-scope.ts` is a pure, no-I/O module deciding which sessions a caller may see:

```ts
visibleAgentIdsFor(isAdmin, memberships): "all" | string[]
isSessionVisible(session, scope): boolean
```

- **Admin** (`isAdmin = true`) → `visibleAgentIdsFor` resolves to `"all"`, and `isSessionVisible` always returns `true` regardless of the session's `agentIds`/`repos`.
- **Member** (non-admin) → resolves to the list of `agentId`s the caller has an `AgentMember` row for (empty list for a member with zero memberships — not an error). When the scope carries an `accountId` (account-bound callers), a session from any other account (or with no `accountId`) is never visible, whatever agents/repos it shares. `isSessionVisible` then returns `true` iff the session's `agentIds` intersects the scope's `agentIds`, **or** the session's `repos` intersects the scope's `repos` (repos are resolved by the caller from the accessible agents' own `repos[]` field, not by this module). Since ACM-7.8 the list and detail routes set `repoOnly` on the scope, so for members the agent-id branch is skipped: `isSessionVisible` returns `true` only when the session has repos and **every** one of them is in the scope's `repos`.

The module deliberately takes already-resolved `isAdmin`/`memberships`/session data as plain arguments rather than performing its own email lookup or task-store fetch — every real caller already has `isAdmin` from its own auth context and can resolve the rest itself, which keeps this module trivially unit-testable against plain fixtures.

**As of 2026-09-12, this visibility model is wired into the session detail page** (`GET /admin/sessions/:id`, `admin-ui.ts` — SESH-4.2 — via `resolveVisibilityScope()`/`deriveSessionVisibilityFromTasks()`/`isSessionVisible()`; an admin always sees the page, a member only when one of the session's own tasks is assigned/claimed by one of their agents or is in one of those agents' repos, and a session outside the caller's scope 404s rather than 403s so its existence isn't leaked), **into the sessions list page** (`GET /admin/sessions`, `admin-ui-sessions-list.ts` — SESH-4.1/4.2 — via the same `resolveVisibilityScope()`/`isSessionVisible()`/`visibleAgentIdsFor()`; an admin sees every session, a non-admin member sees only sessions with a task assigned to one of their agents or in one of those agents' repos, and a member with zero `AgentMember` rows sees an empty page rather than an error). Other session-related routes are not covered by this model.

## Agent page, Settings and who can edit

The platform pages around the coding views are described in [admin-service.md](./platform/admin-service.md) and, for the plain-English version, the [Admin Console Glossary](../site/src/content/docs/admin-console-glossary.mdx) and [Admin Console](../site/src/content/docs/admin-console.mdx) walkthrough.

- **Agent page.** One page per agent with six tabs: Overview, Automation, Environment & repos, Integrations, Access & identity and Policy (`/admin/agents/:id`, then `/automation`, `/environment`, `/integrations`, `/access`, `/policy`). The retired `/configuration` and `/extensions` addresses redirect to Environment & repos and Integrations. Extension cards from `agentDetailCards` land on a tab through their placement; `coding/admin-ui-agent-cards.ts` places the coding cards.
- **Settings.** A sidebar with Personal, Account and Platform sections, listing only the pages the role may open. This repo adds **System crons** to the Account section (`settingsNavItems`, owner-only); templates, images, the Slack config token and the rest come from the platform.
- **Who can edit.** Agent members configure the agents they belong to on every tab; platform admins and account owners also create and delete agents. The coding views (Tasks, PRs, Sessions, Queue & Activity) are read-scoped by role through `coding/view-scope.ts`: admins see every row, owners their account, members the repositories of their agents.

## Timezones

Coding pages (queue activity, tasks, PRs, sessions) render times in the requesting user's timezone: the platform resolves it per request (the user's saved `UserPrefs.timezone`, then the browser `tz` cookie, then `SHIPWRIGHT_ADMIN_TZ`) and exposes it as `c.var.timezone`. `createCodingAdminUIApp`'s `timezone` dep is only the fallback when the platform provides none (default `America/Los_Angeles`); there is no boot-time timezone closure.

## Tasks list owner, origin and Mine / All (PLU-5.2)

The authenticated tasks pages (`/admin/tasks`, board and `?view=table`) show who owns and where each task came from. The table has **Origin** (`originKind: originRef`, e.g. `skill: plan-session`) and **Owner** (the task's requester email) columns; the task detail page shows both as fields. The **Source** cell is an anchor to the task's session `#session-documents` block when the task has a linked `planDocumentId` or `specDocumentId` and a session, and plain text otherwise — rendering never calls GitHub.

A **Mine / All** switch above the quick-add form reuses the sessions behaviour and its helpers (`resolveOwnerView`, `ownerViewParam`, `renderOwnerSwitch` in `admin/src/coding/session-documents.ts`). The view lives in `?owner=`: `?owner=<email>` filters the task-store `GET /tasks` call to that owner (the signed-in user's own email is "Mine"), `?owner=all` or an empty value shows everyone. With no `owner` param the page defaults to Mine when a `limit=1` `GET /tasks?owner=<email>` probe finds a task owned by the signed-in user; a failed probe or unknown identity falls back to All. The current view is written into pagination, state-tab, filter-form and back-link URLs. The public board (`/public/tasks`) is unaffected.

The initiative / idea **quick-add** form has an editable **Owner** field pre-filled with the signed-in user's email; `POST /admin/tasks/quick-add` sends it as the new task's `owner` (a form that omits the field gets the same default; a blanked field creates the task without an owner). With several accounts, admins also get an **Account** select ("Auto (by repo)" plus each account); a chosen account is sent as `?accountId=`, while Auto lets the task store pick the account from the repo. When the task store cannot (repo in several or no accounts, or the account lookup failed) the page shows a "Choose an account" error instead of creating the task. Account users always create in their own account and see no select.

## Public read-only task board (`coding/admin-ui-coding.ts`) — unauthenticated

Mounted at `/public/tasks`. **No authentication required** — renders a read-only task list scoped to a configurable repository. When `SHIPWRIGHT_ADMIN_PUBLIC_REPO` is set, fetches tasks for that repo from the task-store and displays them in a static HTML page with no mutation controls (create/edit/status-change disabled). Each task passes through an allow-list (`toPublicTask` in `admin/src/coding/public-task-view.ts`) before it is rendered, so agent and claimer ids, owner, blocked-reason text and notes never reach the page; a blocked entry keeps its type with no reason, and a human origin's `originRef` is dropped. A PR is linked only when its stored `prUrl` is http(s). When the config is absent or task-store access fails, the page renders in degraded mode (empty table + warning notice). The endpoint is always registered and always accessible; it gracefully degrades when prerequisites are missing.

| Method | Path | Auth | Description |
|---|---|---|---|

**Configuration:**

- `SHIPWRIGHT_ADMIN_PUBLIC_REPO` (optional) — repository slug (format: `org/repo`) scoped for the public board. When set, the board queries and displays tasks for this repo only. When unset, the board renders in degraded mode.

## Chatting with a local agent

There is no HTTP chat endpoint on the agent. Chat flows through the chat service: the admin console's Chat tab (`/admin/chat`) posts user messages to the chat service, and the agent's chat poll loop (`chat-poller.ts`) claims them, runs them through Claude, and posts replies. `task stack` wires all of this up locally, including seeded dev tokens.

## Tooltips

Admin console labels that need explaining (column headers, badges, counters) carry a tooltip whose
text is the first paragraph of the matching entry in the public
[Admin Console Glossary](../site/src/content/docs/admin-console-glossary.mdx), published at
`/docs/admin-console-glossary/`.

**The standard:** the tooltip text is a plain-English summary of 1–3 sentences, at most 280
characters, using generic wording.

**Adding one:**

1. Add an `<h3 id="kebab-case-term">Term</h3>` heading under the right area in the glossary page,
   followed by the summary paragraph. Anchors are explicit and never derived from the heading text.
2. Add a matching entry to `HELP_CATALOGUE` in `admin/src/coding/help-catalogue.ts`, keyed by the same
   kebab-case id, with `anchor` set to that id and `summary` set to the glossary paragraph verbatim.
3. Attach the tooltip to the UI element with `renderHelpTip(id, label)` from `help-catalogue.ts`. An
   unknown id renders nothing, so check the spelling of the id.
4. Add a row to `site/docs-source-map.json` only if you add a new page (the glossary is already listed).

**What the guard checks:** `scripts/help-catalogue-docs.unit.test.ts` compares the catalogue with the
Shipwright-group `<h3>` sections of the glossary. Every section needs a catalogue entry and every entry
needs a section, each summary must equal its section's first paragraph, summaries are at most 280
characters, and each entry's anchor equals its id. Platform-group `<h4>` entries are not checked.
