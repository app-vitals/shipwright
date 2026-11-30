# Plan: admin-e2e-tests

## Pass 1 — 2026-11-29 — specs none

No spec file. Scope was agreed in the planning conversation, following the manual role check in `account-members` (ACM-10.1), where live member checks were waived.

### Problem

Both repos run admin Playwright tests in required GitHub CI checks, but the test servers use in-memory fakes. No browser test starts the real admin app with stored data and signs in as different roles. Member access could only be checked by hand.

### Principles

- Tests live in the repo that owns the code under test, so a CI failure is fixed in the repo where it appears.
- Keep setup small: no Kubernetes, preview environment, cluster provisioning or Google sign-in.

### Design

**Setup (per repo).** Extend the existing required admin Playwright job (`admin-e2e` in each repo's `ci.yml`):

- Add a `postgres:18` service, as the integration job already does, and apply migrations.
- `agent`: start the real admin app (`admin/src/main.ts`) and the real chat service against their own test databases.
- `shipwright`: start the real shipwright admin app (`admin/src/main.ts`, with the coding extension) and the real task store.
- Both apps are configured by environment variables. Leave Kubernetes provisioning off (the provisioner is a no-op unless enabled).
- Sign in by minting the `admin_session` cookie with the test session secret, as `agent/admin/e2e/settings-nav.e2e.ts` already does. No new sign-in route. The admin claim is re-derived from the admin allowlist on renewal, so list the test admin there too.
- Do not use `mock.module()` or fake data for the role specs. Existing browser specs keep their fake-data servers.

**Test data.** Two accounts; a platform admin, an owner and a member; agents with access to different repos, including agents the member is not on and an agent in the second account. `shipwright` also seeds tasks, PRs and sessions across those repos.

**Role settings.** The app is started twice:

| Self-serve | Covers |
|---|---|
| off (matches production) | admin sees everything; member sees only what is tied to their agents |
| on | owner sees everything in their account and nothing in the other; member stays limited |

**Order.** Member access first, then admin and owner. Each area checks both what a user sees and what a direct URL or request refuses (403 or 404).

**Ownership.**

| Repo | Areas |
|---|---|
| agent | Agents, Chat, Settings pages the platform owns, Account pages, agent creation (UI and JSON API) |
| shipwright | Tasks, PRs, Sessions, Queue & Activity, Notifications, and the Settings items shipwright adds |

**Failures.** If a new test finds an access bug in that repo, the fix goes in the same PR. Tests are not skipped or weakened to pass. If a `shipwright` failure comes from `@app-vitals/agent-admin`, the fix goes in `agent`, with an `agent` test that catches it, and the `shipwright` task waits for the release.

### Complexity risks

- Neither app has been started this way in a browser job. Other required settings or outbound calls (for example GitHub lookups) may appear, more likely in `shipwright`. Each setup task first proves that a member can sign in and load one page.
- A package bump in `shipwright` can fail on behavior owned by `agent`. `agent` coverage of its own pages is the first defense.
- The role specs must keep each job within its timeout and the e2e suite budget in `docs/testing.md`.

### Tasks

| Task | Repo | Depends on | Hours | HITL |
|---|---|---|---|---|
| admin-e2e-tests-1.1 run admin browser tests against real services with seeded roles | agent | none | 6 | |
| admin-e2e-tests-1.2 member access browser tests | agent | 1.1 | 5 | |
| admin-e2e-tests-1.3 admin and owner access browser tests | agent | 1.2 | 4 | |
| admin-e2e-tests-2.1 run admin browser tests against real services with seeded roles | shipwright | none | 7 | |
| admin-e2e-tests-2.2 member access browser tests | shipwright | 2.1 | 6 | |
| admin-e2e-tests-2.3 admin and owner access browser tests | shipwright | 2.2 | 4 | |

### Dependency map

```
[START]
  ├─ admin-e2e-tests-1.1 (agent setup)
  │     └─ 1.2 (member)
  │           └─ 1.3 (admin, owner)
  └─ admin-e2e-tests-2.1 (shipwright setup)
        └─ 2.2 (member)
              └─ 2.3 (admin, owner)
```

### Breaking change safety

All tasks add tests and CI setup; no renames, removals or constraint changes. Each is safe to deploy standalone: yes. CI job names stay the same, so required checks need no settings change, and no new CI secrets are needed.

### Decision log

- Location: tests live with the code under test, in each repo's existing required Playwright job. The preview workflows are not used.
- Data: role specs use real apps and temporary databases; existing specs keep fake data.
- Sign-in: test session cookies. No cluster provisioning or Google sign-in.
- Settings: cover self-serve both off and on.
