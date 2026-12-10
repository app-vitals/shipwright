# Plan: admin-navbar-account-selector

Move the account dropdown into the agent admin navbar so the selection persists across pages.

## Pass 1

### Design
- The navbar (`renderShipwrightToolbar` in `lib/web/toolbar.ts`) is built in `app-vitals/agent` and consumed here as the pinned `@app-vitals/agent-*` packages. A shipwright-only change cannot place anything in it, so the slot is added upstream first.
- **Producer (`app-vitals/agent`):** `renderAdminToolbar` gains an optional per-request slot, filled by an admin extension, that `renderShipwrightToolbar` renders in the toolbar.
- **Consumer (shipwright):** the coding extension fills the slot with the account selector. `resolveSelectedAccount` falls back to a cookie when `?account=` is absent. An explicit `?account=<id>` or `all` in the URL overrides the cookie. The selection is written to the cookie on pick. The per-page `renderAccountSelector` calls and the `accountSelectorHtml` plumbing are removed.
- **Persistence:** cookie (approved by Dan); the alternative (carry `?account=` in nav links) was rejected because non-nav links would reset the choice.

### Tasks
| Task | Repo | Depends on | Layer |
|------|------|-----------|-------|
| admin-navbar-account-selector-1.1 | app-vitals/agent | — | Frontend |
| admin-navbar-account-selector-1.2 | app-vitals/shipwright | 1.1 | Frontend |

### Dependency Map
```
[START]
  └─ 1.1 agent: toolbar account-selector slot (no deps)
        └─ 1.2 shipwright: navbar selector + cookie persistence (needs 1.1)
```

### Breaking Change Safety
Both tasks are additive for consumers: the slot is optional, and the cookie only supplies a default when no `?account=` is present. Removal of per-page selectors in 1.2 updates all callers in the same PR. Safe to deploy standalone: yes (1.1), yes (1.2).

### Decision Log
- Dependency edge 1.2 -> 1.1 is a plain edge, not `@released`: no task in `app-vitals/agent` has a recorded `releasedAt`, so the gate cannot be confirmed. Task 1.2 must bump the `@app-vitals/agent-*` pin to the release containing 1.1.

## Pass 2 — 2026-12-09 — follow-up (no spec; requested in Slack)

Pass 1 moved the selector into the navbar but only the coding pages (Tasks, PRs, Queue, Sessions, System crons) follow it. The Agents index, Chat, the metrics dashboard and the settings pages still use their own inline pickers or `?accountId=` filters, so the navbar selection is ignored there.

### Design
- **Mismatch found:** the navbar writes `?account=` and the `shipwright_account` cookie; `app-vitals/agent` pages (Agents, Chat, GitHub Enterprise, Templates, Audit events) read `?accountId=`, and the metrics dashboard has its own `#account-select` picker keyed on `?accountId=`. None read the cookie.
- **Rule (Dan, decision 1):** the navbar is the only account control. Pages default to the cookie selection, an explicit `?account=` (alias `?accountId=`) overrides it, and the inline pickers are removed.
- **Agents + Chat (agent repo):** shared helper resolves account from `?account=` / `?accountId=` / cookie; cookie name is configured by the extension through the admin UI options (`accountCookieName`, set to `shipwright_account` by shipwright) so the agent repo stays product-neutral. Replaces `adminAccountFilter` and its pickers.
- **Metrics dashboard (shipwright):** it renders its own toolbar without the account slot, so it renders the navbar selector for the admin audience, defaults from the cookie and drops its inline picker (which also clashes on `id="account-select"`).
- **Settings (Dan, decision 2):** Preferences, Notifications and the owner's Account page have no account to select and ignore it. Audit events prefills its account filter and Accounts highlights the selection. Templates and GitHub Enterprise resolve one account (the System crons `requireSingle` pattern: "All accounts" falls back to the first account by name) and lose their inline dropdowns. System crons already follows the navbar.
- **Deployment-wide defaults:** being removed in session `account-consistency` (6.4 drops the deployment-wide option from the Templates / Slack / GitHub Apps pages). Task 2.4 edits the same agent files, so it depends on 2.1 and on account-consistency-6.4 (blocked behind 6.3 at planning time). Dan accepted the wait.

### Tasks
| Task | Repo | Depends on | Layer |
|------|------|-----------|-------|
| admin-navbar-account-selector-2.1 | app-vitals/agent | — | Frontend |
| admin-navbar-account-selector-2.2 | app-vitals/shipwright | — | Frontend |
| admin-navbar-account-selector-2.3 | app-vitals/agent | 2.1 | Frontend |
| admin-navbar-account-selector-2.4 | app-vitals/agent | 2.1, account-consistency-6.4 | Frontend |
| admin-navbar-account-selector-2.5 | app-vitals/shipwright | 2.1, 2.3, 2.4 | Frontend |

### Dependency Map
```
[START]
  ├─ 2.1 agent: Agents + Chat follow navbar (no deps)
  │     ├─ 2.3 agent: Audit events + Accounts follow navbar (needs 2.1)
  │     └─ 2.4 agent: Templates + GitHub Enterprise follow navbar (needs 2.1, account-consistency-6.4)
  │           (2.4 also waits on session account-consistency task 6.4)
  │
  │     2.3 ──┐
  │           ├─> 2.5 shipwright: pin bump + set accountCookieName + cross-page smoke (needs 2.1, 2.3, 2.4)
  │     2.4 ──┘
  └─ 2.2 shipwright: metrics dashboard selector (no deps)
```

### Breaking Change Safety
Not purely additive. Additive parts: an explicit `?account=` / `?accountId=` keeps working, the cookie only supplies a default, and `accountCookieName` is optional. Intentional behavior changes (agreed with Dan, decisions 1 and 2):
- "All accounts" on Templates and GitHub Enterprise now falls back to the first account by name (the `requireSingle` pattern) instead of showing all.
- The inline account pickers/dropdowns on Agents, Chat, Templates, GitHub Enterprise and the metrics dashboard are removed; the navbar is the only control.
- `adminAccountFilter` is removed. Export check: it is a module-private function in `@app-vitals/agent-admin` `src/admin-ui.ts` (not exported) and has no references in shipwright, so removal is not an API removal.
Because of the behavior changes, 2.1-2.4 each ship standalone only in the sense that they do not break consumers; the user-visible changes land with them. Agent pages only read the cookie after 2.5 sets `accountCookieName`.

### Decision Log
- Audit events and Accounts pages live in `app-vitals/agent`, so 2.3 targets that repo and depends on 2.1's shared account helper.
- Cookie name: defaulted to an extension-configured `accountCookieName` rather than hard-coding `shipwright_account` in the agent repo — keeps `app-vitals/agent` product-neutral.
- Task 2.5 owns the shipwright wiring: after the pin bump containing 2.1, it sets `accountCookieName` to `shipwright_account` via the admin UI options so agent pages read the navbar cookie.
- `?accountId=` stays as an alias for `?account=` on agent pages — existing bookmarks and links keep working.
- Edge 2.4 -> account-consistency-6.4 is a plain edge, not `@released`: no task in `app-vitals/agent` has a recorded `releasedAt`, so the gate cannot be confirmed. 2.5 bumps the `@app-vitals/agent-*` pin to the release containing 2.1 and 2.4.
- No unplanned spec exists for this pass; the Slack request is the spec, so `specs` is empty and tasks carry no `specNumber`.

## Pass 3 — 2026-12-09 — downstream consumer pairing for 2.4 (no spec; requested in Slack)

The breaking-change gate blocked 2.4: it removes the optional `accounts?` property from the exported `GithubEnterpriseSettingsPageOpts` interface. Every file under `admin/src` is a public subpath of `@app-vitals/agent-admin` (the `./*` export), so that is a real, if small, surface removal. Decision (Dan): keep the removal, no deprecated shim, and have the downstream consumers adapt.

### Design
- The consumer lookup returns two downstream repos, each with its own bump branch. Each consumer bumps its `@app-vitals/agent-*` pin or base tag to the release containing 2.4 and adapts if it passed `accounts` to that interface.
- Shipwright: existing task 2.5 already owns the pin bump. It is still `pending`, so it is patched in place: its 2.4 edge becomes `2.4@released` and its branch becomes the lookup's bump branch.
- Second consumer: new task 2.6 (base-tag bump on the lookup's branch).

### Tasks
| Task | Repo | Depends on | Layer |
|------|------|-----------|-------|
| admin-navbar-account-selector-2.5 (patched) | app-vitals/shipwright | 2.1, 2.3, 2.4@released | Frontend |
| admin-navbar-account-selector-2.6 (new) | app-vitals/specialists | 2.4@released | Frontend |

### Dependency Map
```
2.4 agent: Templates + GitHub Enterprise follow navbar
  ├─@released─> 2.5 shipwright: pin bump + accountCookieName + smoke
  └─@released─> 2.6 specialists: base-tag bump
```

### Breaking Change Safety
2.4 removes `accounts?` from `GithubEnterpriseSettingsPageOpts`: a removal. Add -> migrate -> remove is satisfied by the paired consumer tasks, which are the migrate step. Nothing else in 2.4's diff removes or renames an export.

### Decision Log
- `@released` edges verified: tasks in both consumer repos reach `releasedAt` (shipwright 2.5's sibling 1.2, 21 specialists tasks).
- 2.5 patched instead of adding a duplicate shipwright bump task.
- Bump branches taken from the consumer lookup, not invented.
- No spec exists for this pass; `specs` is empty.
