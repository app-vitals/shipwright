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
