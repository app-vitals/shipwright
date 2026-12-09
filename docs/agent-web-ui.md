# Agent Web UI

> Coding half. The platform half is the vendored snapshot [`docs/platform/agent-web-ui.md`](./platform/agent-web-ui.md), sourced from `app-vitals/agent`.

> The Shipwright agent's browser-facing surfaces — split out of
> [`docs/agent.md`](./agent.md) to keep that file under the docs size-governance
> threshold. Covers the admin chat UI, sessions list UI, session alert sweeper,
> public read-only task board, dev auto-login, PWA shell, and local-agent chat.
> See [`docs/agent.md`](./agent.md) for run modes, the runtime/admin CRUD APIs,
> and the Prisma data model.

---

## Sessions list UI (`admin-ui-sessions-list.ts`) — authenticated

Mounted at `/admin/sessions*`. **Requires authentication** — session cookie or bearer token (same auth as admin CRUD API). Renders a paginated list of sessions grouped by state (Waiting on you / Active / Closed), with query-based filtering and member-scoped visibility. Admins see all sessions; non-admin members see only sessions whose tasks all sit in the repositories of their agents (repo-only, ACM-7.8). When task-store access is unavailable, the page renders in degraded mode (empty sections + warning banner). Each row shows a single merged Session column — the title (falling back to the slug when untitled), with the slug shown underneath in small muted mono text only when it differs from the title — and resolves each session's `agentIds` to agent names (`agentService.listByIds`, raw id fallback when unmatched). Waiting since / Last activity timestamps render in the requesting user's timezone (SPT-1.2): the per-request `c.var.timezone` the platform resolves (saved `UserPrefs.timezone`, then the browser `tz` cookie, then `SHIPWRIGHT_ADMIN_TZ`), with the app's `timezone` dep (default `America/Los_Angeles`) used only when the platform provides none. Same pattern as every other coding admin page. The **Waiting on you** section adds a **Status** column (`waitingStatusBadge()` in `admin-ui-sessions-list.ts`): a red `Blocked` badge when any waiting task is `blocked` or any waiting PR is `pr_blocked`, otherwise a purple `HITL` badge. Blocked wins when a session has both; the column header carries the `sessions-waiting-status` help tooltip. Each row also displays a Follow button (wired to `SessionFollowService` via delegated click handler, FLW-1.1) showing "Follow" or "Following" based on the caller's follow state; clicking posts to the `/admin/sessions/:slug/follow` or `/admin/sessions/:slug/unfollow` endpoint.

| Method | Path | Auth | Description |
|---|---|---|---|

**Owner, documents and Mine / All (PLU-5.1):** Each list row also shows the session's **Owner**; the list carries no document information. A **Mine / All** switch above the filter form is kept in the URL as `?owner=`: `?owner=<email>` filters to that owner (the signed-in user's own email is "Mine"), `?owner=all` (or an empty value) shows everyone. With no `owner` param the page defaults to Mine when the signed-in user owns at least one session (decided by one `limit=1` `GET /sessions?owner=<email>` probe; a failed probe or unknown identity falls back to All), else All. The session detail page (`/admin/sessions/:id`) shows the owner and repos in its header and, when the session has documents, a **Documents** block (`#session-documents`) with exactly three columns: **Kind** (`spec` / `plan` badge), **Path** (repo-relative path as the link text) and **PR status** (a `merged` / `open` / `closed` badge from the document's derived `prState`; no badge when null). The path links to `https://github.com/{repo}/blob/main/{path}` when `prState` is `merged` or null, to the docs PR (`prUrl`, http(s) only) while it is `open`, and is plain text when `closed`. A session with no documents renders without the block. The session detail page also shows an **Assign to me** button (`#session-assign-to-me-btn`) whenever the signed-in user is not already the session's owner; it posts to `/admin/sessions/:slug/assign-to-me` (ACM-8.4), which sets the owner to the caller's email and redirects back with a flash. All of this comes from the task-store session record (`owner`, `homeRepo`, `repos`, `documents`) — rendering never calls GitHub. Helpers live in `admin/src/coding/session-documents.ts`.

**Visibility scoping (SESH-4.1, SSP-6.8):** The sessions list and detail routes use the same visibility logic, now including account-level scoping (SSP-6.8). Scope resolution order: **Platform admins** (`isAdmin=true`) see all sessions across all accounts; the navbar account selector (a toolbar slot from the coding extension, `account-selector.ts`; `?account=<id>`, with `all` meaning every account) narrows the list to one account. The choice is remembered in the `shipwright_account` cookie: an absent `?account=` falls back to the cookie (an unknown cookie value is ignored), and an explicit `?account=` overrides and rewrites it. Non-admins never see the selector or use the cookie; while owners and members are pinned to their own account and a mismatched `?account=` returns `403`. **Account owners** (via `callerScopeResolver`, regardless of the self-serve setting) see only their own account's sessions (no agent/repo overlap required — account membership alone grants access). **Members** (ACM-7.8) are read-only and repo-scoped: they see only sessions in their own account whose repos are all in their agents' repositories (agent assignment alone no longer grants access). A member with zero `AgentMember` rows sees an empty sessions list and receives `404` for any detail route. The visibility scope is computed once per request via `resolveVisibilityScope()` (in `admin-ui-sessions-list.ts`) and applied identically to both list and detail routes. The list route passes the resolved scope (including `accountId` for account users, or no account restriction for admins) to the task-store's `GET /sessions` call; the detail route derives the equivalent shape from the session's tasks via `deriveSessionVisibilityFromTasks()` (in `session-scope.ts`), which uses the same `claimedBy ?? assignee` precedence as `task-store/src/session-rollup.ts` — so a reassigned task's former assignee loses detail access at the same moment the session disappears from their list. For platform admins, the sessions list includes an Account column showing each session's `accountId`; account users and agent members see only their scope's sessions and no account column.

**Degraded mode:** When the task-store service is unavailable or `fetchTaskStoreSessions` is not configured, the sessions list page renders empty sections with a warning banner. The detail route behaves the same way — with no tasks fetched, the member scope check is skipped (it could only ever deny) and the page renders `200` with an empty task list plus the warning banner, rather than `404`ing members during a transient outage. The routes remain accessible and return `200` — callers are not redirected or rejected.

**Configuration:**

- Task-store connection is inherited from the agent's main config (`SHIPWRIGHT_TASK_STORE_URL` and `SHIPWRIGHT_TASK_STORE_TOKEN`). No additional env vars required for this route.

## Session alert sweeper (`session-alert-sweeper.ts`) — background job

`SessionAlertSweeper` is one of the admin service's background loops (SESH-7.4); alongside per-agent `trial-expiry-sweeper.ts` and `trial-expiry-warning-sweeper.ts` (for cron lockdown and pre-expiry warnings), plus account-level `account-trial-expiry-sweeper.ts` and `account-trial-warning-sweeper.ts`, it is registered as a background pass via the coding `AdminExtension`'s `backgroundPasses` hook during admin boot (in `@app-vitals/agent-admin/admin-boot`), never inside route handlers like `createAdminUIApp()` which must stay side-effect-free. The other four have no browser-facing surface of their own; see [`agent-key-files.md`](./agent-key-files.md) for their per-file detail. `SessionAlertSweeper` itself, every tick:

1. Fetches the task-store's `waiting` and `closed` sessions (`GET /sessions?state=waiting`/`?state=closed`, admin token, `limit=500`).
2. Materializes auto-follows: for each user with `UserPrefs.autoFollowSessions = true` who can already see a waiting session, has no existing `SessionFollow` row, and whose auto-follow boundary (`autoFollowSince`, else the prefs row's `createdAt`) predates the session, upserts a `SessionFollow` row.
3. Sends one `immediate` push the first time a follower is alerted about a waiting session, and at most one `reminder` per later local day once that user's `reminderHourLocal` has passed — derived entirely from `SessionAlertState.lastAlertedAt` (the schema stores no "kind" column).
4. Sends one `completed` push per follower of a closed session, then deletes that pair's `SessionFollow` + `SessionAlertState` rows so it never fires again.
5. Prunes the `SessionAlertState` row of any follower who has lost visibility of the session (membership revoked / repo removed), sending them nothing.

Pushes reuse `PushService.notifySession()` — the same Web Push delivery path as the chat-reply notifier (`POST /admin/push/notify`) — so they share the same VAPID configuration and the same `SHIPWRIGHT_ADMIN_PUSH_MAX_DETAIL` operator ceiling. Not re-entrant: an in-flight guard makes an overlapping tick (a slow task-store fetch under a short interval) return an all-zero result rather than racing the sweep already running; this guard is per-process, so running more than one admin replica needs a shared lock not introduced by this task.

See [`docs/session-notifications.md`](./session-notifications.md) for the follow/mute data model, the per-user notification-detail policy, and the `session-scope.ts` visibility model this sweeper enforces when pruning followers.

**Configuration:**

- The sweeper only starts when Web Push is fully configured (`SHIPWRIGHT_ADMIN_VAPID_PUBLIC_KEY` + `SHIPWRIGHT_ADMIN_VAPID_PRIVATE_KEY` + `SHIPWRIGHT_ADMIN_VAPID_SUBJECT`) **and** `SHIPWRIGHT_TASK_STORE_URL` + `SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN` are set — otherwise it is never registered (not degraded-mode; simply absent).
- `SHIPWRIGHT_ADMIN_SESSION_ALERT_INTERVAL_MS` (optional, default `60000`) — tick cadence in ms. Blank, non-numeric, zero, or negative values fall back to the default.
- See [`configuration-agent.md`](./configuration-agent.md#metrics--admin--chat--task-store-services) for the full env var reference.

## Tasks list owner, origin and Mine / All (PLU-5.2)

The authenticated tasks pages (`/admin/tasks`, board and `?view=table`) show who owns and where each task came from. The table has **Origin** (`originKind: originRef`, e.g. `skill: plan-session`) and **Owner** (the task's requester email) columns; the task detail page shows both as fields. The **Source** cell is an anchor to the task's session `#session-documents` block when the task has a linked `planDocumentId` or `specDocumentId` and a session, and plain text otherwise — rendering never calls GitHub.

A **Mine / All** switch above the quick-add form reuses the sessions behaviour and its helpers (`resolveOwnerView`, `ownerViewParam`, `renderOwnerSwitch` in `admin/src/coding/session-documents.ts`). The view lives in `?owner=`: `?owner=<email>` filters the task-store `GET /tasks` call to that owner (the signed-in user's own email is "Mine"), `?owner=all` or an empty value shows everyone. With no `owner` param the page defaults to Mine when a `limit=1` `GET /tasks?owner=<email>` probe finds a task owned by the signed-in user; a failed probe or unknown identity falls back to All. The current view is written into pagination, state-tab, filter-form and back-link URLs. The public board (`/public/tasks`) is unaffected.

The initiative / idea **quick-add** form has an editable **Owner** field pre-filled with the signed-in user's email; `POST /admin/tasks/quick-add` sends it as the new task's `owner` (a form that omits the field gets the same default; a blanked field creates the task without an owner). With several accounts, admins also get an **Account** select ("Auto (by repo)" plus each account); a chosen account is sent as `?accountId=`, while Auto lets the task store pick the account from the repo. When the task store cannot (repo in several or no accounts, or the account lookup failed) the page shows a "Choose an account" error instead of creating the task. Account users always create in their own account and see no select.

## Public read-only task board (`coding/admin-ui-coding.ts`) — unauthenticated

Mounted at `/public/tasks`. **No authentication required** — renders a read-only task list scoped to a configurable repository. When `SHIPWRIGHT_ADMIN_PUBLIC_REPO` is set, fetches tasks for that repo from the task-store and displays them in a static HTML page with no mutation controls (create/edit/status-change disabled). When the config is absent or task-store access fails, the page renders in degraded mode (empty table + warning notice). The endpoint is always registered and always accessible; it gracefully degrades when prerequisites are missing.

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
