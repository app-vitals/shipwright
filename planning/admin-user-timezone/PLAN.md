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

## Pass 2 — 2026-12-01 — unblock admin-user-timezone-1.1

1.1 blocked itself (`requirements_not_met`) on two prerequisites pass 1 missed.

### Findings
- **Shipwright migration guard.** `app-vitals/agent`'s required `shipwright consumer compat` check runs shipwright `main`'s `admin/src/platform-migrations.unit.test.ts`. A table rename is non-additive, so it fails until the migration name is in `REVIEWED_REMOVALS`. The set is name-only, so the entry can land before the migration exists.
- **Prisma model name.** Shipwright tests call `prisma.userNotificationPrefs` directly, so in 1.1 the model stays `UserNotificationPrefs` with `@@map("UserPrefs")`. The model rename moves to 4.1, after 3.1 stops using the client directly.
- **Red agent `main`.** #369 deleted `member-id-stamp.ts` but left its unit test (added by #382), so agent `main` was red and ACM-5.1 went to "Post-merge CI failed". Fixed by app-vitals/agent#391; no task needed.

### Tasks
| Task | Repo | Depends on | Blocks | HITL |
|------|------|-----------|--------|------|
| admin-user-timezone-5.1 | app-vitals/shipwright | — | 1.1 | |

```
[START]
  └─ 5.1 allow the UserPrefs rename in the migration guard (no deps)
        └─ 1.1 rename + timezone column + aliases (needs 5.1, ACM-5.1 once unblocked)
```

### Changes to pass 1 tasks (applied with PATCH, not re-planned)
- 1.1: dependencies add 5.1; acceptance criteria keep the model name with `@@map("UserPrefs")`.
- 4.1: also renames the Prisma model to `UserPrefs` and updates the client accessor.

### Breaking Change Safety
5.1 only adds a name to an allow-list in a test: safe to deploy standalone: yes. It must be merged before 1.1's PR checks run.

### Decision Log
- ACM-5.1 kept as 1.1's dependency, to be unblocked once #391's CI is green: defaulted — its PR merged and its block was only the red CI.
- Fix for the stale test not queued: #391 already merged it.

## Pass 3 — 2026-12-01 — unblock admin-user-timezone-3.1

3.1 blocked itself (`requirements_not_met`): published `@app-vitals/agent-admin` 1.113.0 still exposes the Prisma delegate as `prisma.userNotificationPrefs`, the model rename sits in 4.1, and 4.1 depends on 3.1. 3.1 was redirected to keep the old delegate and picked up by the loop immediately, so it is not edited again here.

### Findings
- **Generated client.** Shipwright's Prisma client (`admin/prisma/client/`, gitignored) is generated from the agent-admin schema. When 4.1 renames the model, the next pin bump turns `prisma.userNotificationPrefs` into `prisma.userPrefs` across shipwright.
- **Compat deadlock.** 4.1's "consumer compat passes against shipwright main" cannot hold while main calls the old delegate, and a shipwright change to the new name cannot go green until 4.1 is released.

### Design
Expand, migrate, contract across repos. 6.1 adds one accessor in shipwright, `prefsDelegate(prisma)`, returning `prisma.userPrefs ?? prisma.userNotificationPrefs`, and routes every call through it, so main compiles and runs against both generated clients. 4.1 then renames the model safely. After the release, 8.1 deletes the accessor and calls `prisma.userPrefs` directly.

### Tasks
| Task | Repo | Depends on | Blocks | HITL |
|------|------|-----------|--------|------|
| admin-user-timezone-6.1 | app-vitals/shipwright | 3.1 | 4.1, 8.1 | |
| admin-user-timezone-7.1 | app-vitals/shipwright | 4.1 | 8.1 | |
| admin-user-timezone-8.1 | app-vitals/shipwright | 6.1, 7.1 | — | |

```
[START]
  └─ 3.1 migrate to UserPrefsService, keep old delegate (in progress)
        └─ 6.1 prefsDelegate accessor, both names compile
              └─ 4.1 remove aliases, rename Prisma model (agent)
                    └─ 7.1 release gate
                          └─ 8.1 drop accessor, use prisma.userPrefs
```

### Changes to earlier tasks (applied with PATCH, not re-planned)
- 4.1: dependencies 3.1 → 6.1; description no longer claims shipwright stopped calling the old accessor; compat AC names the accessor as the reason it passes.

### Breaking Change Safety
- 6.1 is additive: safe to deploy standalone: yes.
- 4.1 renames a model that shipwright consumes, which is safe only after 6.1 is on main.
- 8.1 removes the accessor only after 7.1 confirms the pin includes the rename; safe to deploy standalone: yes once 7.1 is done.

### Decision Log
- Accessor over a bundled pin bump: chosen by Dan; keeps the bump PR green and compat green on both sides.
- 3.1 left untouched: it was already in progress when this pass ran.
- Milestones numbered 6, 7, 8 (one task each) to continue after the highest existing milestone 5.
