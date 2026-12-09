# Session Notifications

Session-follow lets a user follow a task-store [Session](./task-store.md) and receive a Web Push notification about it — the session-lifecycle sibling of the chat "your agent replied" push flow documented in [`docs/agent-web-ui.md`](./agent-web-ui.md)'s "PWA shell" section (service worker, VAPID env vars, and the `PushSubscription` model). It reuses that same `PushSubscription`/VAPID infrastructure, but adds its own business-domain state: follow/mute per user per session, per-user notification prefs, and a per-user/per-session `SessionAlertState` row kept for unfollow cleanup.

Nothing in this repo creates or reads follow state any more: the Settings notifications page, `SessionFollowService` (`session-follow-service.ts`), the Follow/Unfollow routes and the session alert sweeper were all removed. What remains here is the visibility model (`admin/src/coding/session-scope.ts`), and the platform-side pieces in `@app-vitals/agent-admin` (`push-content` for the notification content policy, `push-service`'s `notifySession()` for delivery, and the `SessionFollow`/`UserPrefs`/`SessionAlertState` Prisma models). Per-file detail: [agent-key-files.md](./agent-key-files.md). Prisma models: [agent.md's Data model table](./agent.md#data-model).

---

## Data model

Three models, all in the `@app-vitals/agent-admin` Prisma schema (`prisma/schema/` in the package), none tied to an `Agent` (no cascade on agent deletion):

| Model | Purpose | Key fields |
|---|---|---|
| `SessionFollow` | A user following a session | `userEmail`, `sessionSlug`, `muted` (boolean). Unique on `[userEmail, sessionSlug]`. |
| `UserPrefs` (platform-owned) | Per-user settings | `memberId` (the `AccountMember.id`), `timezone` (nullable IANA name; owned by the platform's Preferences page), plus platform-owned push columns. |
| `SessionAlertState` | Per-user/per-session alert state | `userEmail`, `sessionSlug`, `lastAlertedAt`. Unique on `[userEmail, sessionSlug]`. |

Shipwright has no reader or writer for any of these three models: no code here follows or unfollows a session, reads or writes the auto-follow and reminder-hour preferences, or touches alert state.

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

`PushService.notifySession()` (`@app-vitals/agent-admin/push-service`) is the delivery call for the session lifecycle kinds (`"immediate"`, `"reminder"`, `"completed"`). It has no caller in this repo since the session alert sweeper was removed.

## Removed: the Notifications settings page

`GET`/`POST /admin/settings/notifications` and `POST /admin/settings/notifications/unfollow` no longer exist (they return 404), and the Settings sidebar has no Notifications item. The per-session Follow/Unfollow buttons, `/admin/sessions/:slug/{follow,unfollow}` and `GET /session-follows` were removed earlier. Chat threads keep their own push toggle, which lives in the agent repo.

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

## Timezones

Coding pages (queue activity, tasks, PRs, sessions) render times in the requesting user's timezone: the platform resolves it per request (the user's saved `UserPrefs.timezone`, then the browser `tz` cookie, then `SHIPWRIGHT_ADMIN_TZ`) and exposes it as `c.var.timezone`. `createCodingAdminUIApp`'s `timezone` dep is only the fallback when the platform provides none (default `America/Los_Angeles`); there is no boot-time timezone closure.

