# Plan: service-for-tag-mcp-server

Follow-up to #6577 (mcp-server-v* chart-release trigger). `service_for_tag()` in
`.github/workflows/lib/chart-tag-utils.sh` maps release tags to service keys but has no
`mcp-server-v*` case, while `values_paths_for_service`, `stamp_pins` and the drift check
already include `mcp-server`. The function has no production callers (only tests), so this
is a consistency tidy-up with no runtime impact.

## Pass 1 — 2026-12-19 — no spec (verbal description)

### Design
- Business logic: add `mcp-server-v*) echo "mcp-server" ;;` to the `case` in `service_for_tag()`.
- Tests: add one `assert_eq` in `.github/workflows/test-check-chart-drift.sh` beside the existing `service_for_tag` assertions.
- No API, UI or DB changes. Safe to deploy standalone: yes.

### Tasks
| Task | Depends on | Blocks | HITL |
|------|-----------|--------|------|
| service-for-tag-mcp-server-1.1 | — | — | |

### Decision Log
- Session slug: chose `service-for-tag-mcp-server` — derived from the change; no spec supplied.
