# Plan: system-crons-collapsed

Admin Settings → System crons: render every system cron collapsed by default so all crons line up in a compact list showing name, description tooltip and Enabled/Disabled status.

## Pass 1

### Design
- `renderCronCard` in `admin/src/coding/admin-ui-system-crons.ts` becomes a native `<details>` (closed by default). The `<summary>` holds the cron name, the existing info tooltip (`cron-info` popover from SCU-2.1) and the Enabled/Disabled badge.
- Schedule/scope line, template form, scope control, recent runs, repo history and the Enable/Disable form move into the expanded body. Form posts and `SCOPE_SCRIPT` hooks are unchanged.
- The tooltip button sits inside `<summary>`; clicking it must not toggle the row (prevent default / stop propagation), while hover/focus still shows the popover.
- Use `data-system-cron` on the `<details>` so existing selectors keep working. A draft re-render after a failed save (opts.draft) opens that cron so the error context is visible.

### Tasks
| Task | Depends on | HITL |
|---|---|---|
| system-crons-collapsed-1.1 feat(admin): collapse system cron cards by default | — (SCU-2.1/2.2 already deployed) | no |

### Breaking change safety
Presentation only; no API/route/DB change. Safe to deploy standalone: yes.

### Decision Log
- Enable/Disable button: moved inside the expanded body — keeps the collapsed row to name, tooltip, status.
- Cron with a validation-error draft opens expanded — otherwise the error would be hidden.
