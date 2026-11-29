# Plan: admin-user-timezone

Per-user display timezone for the admin UI. Requested by Dan McAulay; no spec file (verbal brief, decisions below).

## Pass 1 — 2026-11-29 — verbal brief

### Decisions
- Scope: per user (no account default).
- Fallback chain: user setting, then browser timezone, then the deployment default (`SHIPWRIGHT_ADMIN_TZ`, else `America/Los_Angeles`).
- API stays UTC; only the admin UI converts.
- Preference lives on the existing per-user prefs table, renamed `UserNotificationPrefs` -> `UserPrefs` so it scales to more preferences. Read and written by `memberId`, never by email (ACM-5.1 is dropping email key columns).

### Design
**Where it lives.** Schema, migrations, `UserNotificationPrefsService` and the platform pages ship from `app-vitals/agent` (`admin/`) as `@app-vitals/agent-admin`. Shipwright receives one process-wide `timezone` (boot-time closure in `createCodingAdminUIApp`, `coding-admin-extension.ts:289`) and the session-alert sweeper takes the same value. Per-user timezone therefore needs a platform change first, then a shipwright migration.

**DB.** Rename model and table to `UserPrefs` (`@@map`, `ALTER TABLE ... RENAME`, no data copy). Add nullable `timezone` (IANA name, validated on write with `Intl.DateTimeFormat`).

**Business logic.** A resolver picks the request's timezone: stored user setting, else a `tz` cookie set by a small client script from `Intl.DateTimeFormat().resolvedOptions().timeZone`, else the deployment default. Invalid values fall through to the next source (an invalid IANA name throws RangeError at render time, see `admin-boot.ts:660`).

**Views/UX.** A timezone picker on the user settings page, with "use browser timezone" as the unset state. The pages already accept `opts.timezone`, so the change is plumbing the per-request value in instead of the boot-time one.

**Sweeper.** `reminderHourLocal` is interpreted in a timezone today; it should follow the user's timezone.

### Compatibility (consumer-compat)
`app-vitals/agent`'s required `shipwright consumer compat` check typechecks shipwright `main` against the packed package. Shipwright imports `UserNotificationPrefsService` and `UserNotificationPrefsPatch` (`session-follow-service.ts:23-24`), so renaming them fails that check. The platform rename therefore keeps deprecated alias exports (additive), shipwright migrates, then a contract task removes the aliases.

Blind spot: the sweeper reads `prisma.userNotificationPrefs.findMany()` through its own structural interface (`session-alert-sweeper.ts:135,419`). Compat typecheck does not see it and shipwright's tests use fakes, so the table rename would only fail at runtime. Task 3.1 must change it and test it against the real client.

Rollout note: migrations run at boot from the same package, so the new schema and shipwright's renamed references ship together. An old pod briefly queries the renamed table during a rolling deploy; this only affects session-follow and reminder paths and self-heals.

### Tasks
| Task | Repo | Depends on | Blocks | HITL |
|------|------|-----------|--------|------|
| admin-user-timezone-1.1 | app-vitals/agent | ACM-5.1 | 1.2, 2.1 | |
| admin-user-timezone-1.2 | app-vitals/agent | 1.1 | 2.1 | |
| admin-user-timezone-2.1 | app-vitals/shipwright | 1.1, 1.2 | 3.1 | |
| admin-user-timezone-3.1 | app-vitals/shipwright | 2.1 | 4.1 | |
| admin-user-timezone-4.1 | app-vitals/agent | 3.1 | | |

```
[PRIOR SESSIONS]
  └─ ACM-5.1: drop email key columns from per-user tables [in_progress]
[START]
  └─ 1.1 rename + timezone column + aliases (needs ACM-5.1)
        └─ 1.2 resolver, picker, browser cookie
              └─ 2.1 release gate
                    └─ 3.1 shipwright migrate
                          └─ 4.1 remove aliases
```

### Breaking Change Safety
Rename of an exported service/type and a table: add (1.1 keeps aliases) -> migrate (3.1) -> remove (4.1, only after 3.1 is deployed). 1.1 safe to deploy standalone: yes. 3.1 depends on the release gate. 4.1 is a contraction and depends on 3.1.

### Decision Log
- ACM-5.1 only as a prerequisite: defaulted — ACM-5.2 drops `Task.owner`, which does not touch this table.
- Release-gate task lives in shipwright: defaulted — `scripts/check-platform-pin.sh` is a shipwright script.
- Rename kept atomic rather than zero-blip expand/contract on the table: Dan approved 2026-11-29.
