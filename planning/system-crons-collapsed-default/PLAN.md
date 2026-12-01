# Plan: system-crons-collapsed-default

Requested by the admin team. Collapse every system cron card on `/admin/settings/system-crons` by default and keep the Enable/Disable button reachable without expanding.

## Design

- **Views/UX** — `admin/src/coding/admin-ui-system-crons.ts`, `renderCronCard`: the card is a plain `<div class="card">` today. Wrap it in a native `<details>` (closed by default, no JS). `<summary>` holds name, info tooltip, id, Enabled/Disabled badge and the existing Enable/Disable form. Schedule line, edit form and run history go in the collapsed body.
- **Existing behavior** — the Enable/Disable button already exists (POST `.../{id}/enable|disable`); this plan only moves it into the summary so it stays visible when collapsed.
- **Draft/error state** — a card whose `draft` is set (failed Save) renders `open`; all others stay closed.
- **APIs / DB / business logic** — none.
- **Breaking changes** — none; markup only. Safe to deploy standalone: yes.

## Tasks

| Task | Title | Depends on | HITL |
|---|---|---|---|
| system-crons-collapsed-default-1.1 | feat: collapse system cron cards by default | — | |

Dependency map: `[START] └─ system-crons-collapsed-default-1.1 (no deps)`

## Decision Log

- Draft card open on failed Save: confirmed by Dave (kept open, others closed).
- No spec document: planned from a verbal request.
