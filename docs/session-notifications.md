# Session Notifications

Session-follow lets a user follow a task-store [Session](./task-store.md) and receive a Web Push notification about it — the session-lifecycle sibling of the chat "your agent replied" push flow documented in [`docs/agent-web-ui.md`](./agent-web-ui.md)'s "PWA shell" section (service worker, VAPID env vars, and the `PushSubscription` model). It reuses that same `PushSubscription`/VAPID infrastructure, but adds its own business-domain state: follow/mute per user per session, per-user notification prefs, and a per-user/per-session alert cooldown.

Implemented across `admin/src/coding/session-follow-service.ts` (CRUD), `@app-vitals/agent-admin/push-content` (session notification content policy), `@app-vitals/agent-admin/push-service`'s `notifySession()` (delivery), `admin/src/coding/session-alert-sweeper.ts` (the background job that calls `notifySession()`, stamps `SessionAlertState.lastAlertedAt`, and prunes followers who lose visibility), `admin/src/coding/admin-ui-sessions.ts` (the settings page), `@app-vitals/agent-admin/admin-ui-push-test` (the "Send test notification" route mounted alongside it), `admin/src/coding/admin-ui-session-follow.ts` (follow/unfollow routes), and `admin/src/coding/session-scope.ts` (the visibility model). Per-file detail: [agent-key-files.md](./agent-key-files.md). Prisma models: [agent.md's Data model table](./agent.md#data-model).

---

## Data model

Three models, all in the `@app-vitals/agent-admin` Prisma schema (`prisma/schema/` in the package), none tied to an `Agent` (no cascade on agent deletion):

| Model | Purpose | Key fields |
|---|---|---|
| `SessionFollow` | A user following a session | `userEmail`, `sessionSlug`, `muted` (boolean). Unique on `[userEmail, sessionSlug]`. |
| `UserPrefs` (platform-owned; shipwright reads and writes it through `UserPrefsService` from `@app-vitals/agent-admin/user-prefs` and the `prisma.userPrefs` delegate) | Per-user settings | `memberId` (the `AccountMember.id`; one row per member, not per session — shipwright keys it by member and never reads or writes the email column), `autoFollowSessions` (default `true`), `reminderHourLocal` (default `9`, validated to an integer in `[0, 23]`), `autoFollowSince`, `timezone` (nullable IANA name; the user's display timezone, owned by the platform's Preferences page). |
| `SessionAlertState` | Per-user/per-session alert cooldown | `userEmail`, `sessionSlug`, `lastAlertedAt`. Unique on `[userEmail, sessionSlug]`. |

`SessionAlertState.lastAlertedAt` is written by `session-alert-sweeper.ts`'s `stampAlertState()` (an upsert, keyed per user/session) after every immediate/reminder push `sweepWaitingSession()` sends — the cooldown state the model was built to hold. A completed push instead goes through `sweepClosedSession()`, which deletes the `SessionAlertState` row (along with the `SessionFollow` row) as terminal cleanup rather than stamping it. `SessionFollowService.unfollow()` additionally deletes the caller's `SessionAlertState` row for the slug as cleanup, so a stale cooldown timestamp doesn't linger past unfollowing.

`SessionFollowService` (`admin/src/coding/session-follow-service.ts`) is the sole entry point — routes never touch these three Prisma models directly:

- `follow(userEmail, sessionSlug)` — idempotent upsert. Re-following an already-followed (possibly muted) session un-mutes it rather than erroring.
- `unfollow(userEmail, sessionSlug)` — idempotent delete of both the `SessionFollow` row and the matching `SessionAlertState` row.
- `listByUser(userEmail)` — all sessions a user follows, muted or not.
- `getOrCreatePrefs(userEmail)` / `updatePrefs(userEmail, input)` — resolve the email to its `AccountMember.id` (`PrincipalLookupService.findIdByEmail`) and read/write the `UserPrefs` row through `UserPrefsService`, upserting a default row on first access. A user with no member record gets `null` back and nothing is saved; the Notifications page shows a message instead. `updatePrefs` throws `BadRequestError` (mapped to HTTP 400 by callers) if `reminderHourLocal` is outside `[0, 23]`.

## Notification detail-level policy

Session notifications reuse the same three-tier detail levels as the chat-reply push flow (`PushDetailLevel`: `"generic" | "title" | "preview"`), and the same effective-level formula, in `@app-vitals/agent-admin/push-content`:

```
effective level = min(operator ceiling, per-subscription opt-in, per-call ceiling)
```

- **Operator ceiling** — `SHIPWRIGHT_ADMIN_PUSH_MAX_DETAIL` (defaults to `"title"`), a server-wide hard cap.
- **Per-subscription opt-in** — `PushSubscription.detailOptIn` (defaults to `"generic"`, the safest level), set per browser/device.
- **Per-call ceiling** — the `level` argument `PushService.notifySession(session, level, kind)` is called with. A caller can ask for less detail than the subscription allows, never more; `resolveDetailLevel` is applied twice (once against the operator ceiling inside `sendToUsers`, once against the caller's `level`) so the invariant holds regardless of call site.

`buildSessionNotificationPayload(level, kind, session)` renders the payload for one of three lifecycle kinds — `"immediate"` ("A session needs you"), `"reminder"` ("Still waiting on you"), `"completed"` ("Session completed") — with the same austerity rule as chat replies:

| Level | Body content |
|---|---|
| `generic` | Empty body — title only. |
| `title` | The session's title, sanitized. |
| `preview` | The `reason` field (why the session needs attention) if present, else the title — sanitized, truncated to 120 chars. |

`sanitizePublic()` scrubs id/repo/path/cost-shaped substrings (Prisma cuids, `owner/repo`-style slugs, `agt_...`-style ids, `$1,234.56`-style costs) out of the user-authored title/reason before either can reach a locked screen — conservative by design, so an innocuous slash-word being redacted is preferred over a real leak. The deep link (`url: /admin/sessions/:slug`) and the coalescing `tag` (`shipwright-session-:slug`) are the only fields allowed to carry the session slug; neither is rendered on the lock screen.

`PushService.notifySession()` (`@app-vitals/agent-admin/push-service`) is called by `session-alert-sweeper.ts` — the session-lifecycle event source this payload logic was built for — once per non-muted, still-visible follower: with kind `"immediate"`/`"reminder"` for a session still waiting on them, and `"completed"` when the session closes.

## `/admin/settings/notifications` page

`admin/src/coding/admin-ui-sessions.ts` registers three routes, mounted by the coding extension's admin UI (`coding/admin-ui-coding.ts`). All three are **admin-only** — a non-admin caller gets `403 Forbidden` (unlike the follow/unfollow routes below, which apply the session-visibility check instead of an admin gate):

| Method | Path | Description |
|---|---|---|
| GET | `/admin/settings/notifications` | Renders the page inside the platform's settings layout (sidebar resolved from the extension's `settingsNavItems`, see `coding-settings-nav.ts`): the shared Web Push subscribe/unsubscribe toggle (reused verbatim from the chat push flow, with placeholder `agentId`/`threadId` values since the page isn't scoped to one thread), a "Send test notification" button (`renderPushTestControl()`, `admin-ui-push-test.ts`) shown under the toggle whenever push is enabled, the `autoFollowSessions` checkbox and `reminderHourLocal` number input (labelled in the requesting user's timezone, falling back to `SHIPWRIGHT_ADMIN_TZ`), and a table of the caller's non-muted followed sessions with per-row Unfollow buttons. |
| POST | `/admin/settings/notifications` | Saves prefs from a form body (`autoFollowSessions`, `reminderHourLocal`). Calls `updatePrefs()`; a `BadRequestError` (bad `reminderHourLocal`) re-renders the page with a `400` and an inline error instead of throwing. |
| POST | `/admin/settings/notifications/unfollow` | Form POST with `sessionSlug`; calls `unfollow()` and redirects back to the settings page (`302`). Missing `sessionSlug` is a silent no-op redirect. |

The followed-sessions list filters out muted rows (`follows.filter(f => !f.muted)`) — a muted-but-still-followed session (not currently reachable from any UI, since nothing sets `muted` outside `follow()`'s un-mute-on-refollow path) would not appear here.

## Follow / unfollow a session

`admin/src/coding/admin-ui-session-follow.ts` registers two routes, mounted next to the settings routes:

| Method | Path | Description |
|---|---|---|
| POST | `/admin/sessions/:slug/follow` | Admins may follow any session. Non-admins must pass the [visibility check](#session-visibility-model-session-scopets) — a session the caller can't see returns `404` (not `403`, to avoid confirming the session's existence). Returns `{ sessionSlug, following: true }` (`200`). |
| POST | `/admin/sessions/:slug/unfollow` | No visibility check — removing your own follow state doesn't require re-proving visibility, mirroring the settings page's unfollow route. Returns `{ sessionSlug, following: false }` (`200`). |

## Session visibility model (`session-scope.ts`)

`admin/src/coding/session-scope.ts` is a pure, no-I/O module deciding which sessions a caller may see:

```ts
visibleAgentIdsFor(isAdmin, memberships): "all" | string[]
isSessionVisible(session, scope): boolean
```

- **Admin** (`isAdmin = true`) → `visibleAgentIdsFor` resolves to `"all"`, and `isSessionVisible` always returns `true` regardless of the session's `agentIds`/`repos`.
- **Member** (non-admin) → resolves to the list of `agentId`s the caller has an `AgentMember` row for (empty list for a member with zero memberships — not an error). When the scope carries an `accountId` (account-bound callers), a session from any other account (or with no `accountId`) is never visible, whatever agents/repos it shares. `isSessionVisible` then returns `true` iff the session's `agentIds` intersects the scope's `agentIds`, **or** the session's `repos` intersects the scope's `repos` (repos are resolved by the caller from the accessible agents' own `repos[]` field, not by this module). Since ACM-7.8 the list and detail routes set `repoOnly` on the scope, so for members the agent-id branch is skipped: `isSessionVisible` returns `true` only when the session has repos and **every** one of them is in the scope's `repos`.

The module deliberately takes already-resolved `isAdmin`/`memberships`/session data as plain arguments rather than performing its own email lookup or task-store fetch — every real caller already has `isAdmin` from its own auth context and can resolve the rest itself, which keeps this module trivially unit-testable against plain fixtures.

**As of 2026-09-12, this visibility model is wired into `POST /admin/sessions/:slug/follow`** (via `memberCanSeeSession()` in `admin-ui-session-follow.ts`, which fails closed — returns not-visible — whenever `fetchTaskStoreSession` is unconfigured, the session lookup fails, or the session doesn't exist), **into the session detail page** (`GET /admin/sessions/:id`, `admin-ui.ts` — SESH-4.2 — via `resolveVisibilityScope()`/`deriveSessionVisibilityFromTasks()`/`isSessionVisible()`; an admin always sees the page, a member only when one of the session's own tasks is assigned/claimed by one of their agents or is in one of those agents' repos, and a session outside the caller's scope 404s rather than 403s so its existence isn't leaked), **into the sessions list page** (`GET /admin/sessions`, `admin-ui-sessions-list.ts` — SESH-4.1/4.2 — via the same `resolveVisibilityScope()`/`isSessionVisible()`/`visibleAgentIdsFor()`; an admin sees every session, a non-admin member sees only sessions with a task assigned to one of their agents or in one of those agents' repos, and a member with zero `AgentMember` rows sees an empty page rather than an error), **and into the session-alert-sweeper background job** (`session-alert-sweeper.ts` imports `isSessionVisible`/`visibleAgentIdsFor` directly to prune any follower who has lost visibility of a session before sending it a push). It is **not yet wired into**:

- `/admin/sessions/:slug/unfollow` (skips the check by design — see above)
- `/admin/settings/notifications` (admin-only gate instead; a non-admin member never reaches a place that would need this check)

Wiring the remaining routes to this same visibility model is tracked as follow-up work, not part of this doc's scope.

## Timezones

Coding pages (queue activity, tasks, PRs, sessions, notification settings) render times in the requesting user's timezone: the platform resolves it per request (the user's saved `UserPrefs.timezone`, then the browser `tz` cookie, then `SHIPWRIGHT_ADMIN_TZ`) and exposes it as `c.var.timezone`. `createCodingAdminUIApp`'s `timezone` dep is only the fallback when the platform provides none (default `America/Los_Angeles`); there is no boot-time timezone closure.

Follow and alert state is keyed on account + slug: the follow, unfollow and Notifications routes address `SessionFollow`/`SessionAlertState` rows by `[userEmail, accountId, sessionSlug]`, so the same slug in two accounts keeps independent state. A member's follow is keyed on their own account and checked against the member repo rule (every session repo is one of their agents' repos); an admin's follow is checked against the session in the selected account (`?accountId=` or `?account=`) and keyed on that session's account. Unfollowing in an account also deletes any legacy (no account) follow and alert-state row for the slug, since a legacy row still counts as following that account's session. The sweeper reads and stamps rows by the session's account (legacy rows with no account still match), applies the same repo-only rule to members, and prunes only the losing account's alert state (plus any legacy row for the slug).

The session alert sweeper evaluates each follower's `reminderHourLocal` and the local-day boundary used for "one reminder per day" in that follower's own `timezone`, falling back to the deployment default (`SHIPWRIGHT_ADMIN_TZ`) for users with none saved. Prefs are read and written by `memberId` only.
