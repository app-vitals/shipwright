# Entropy patrol

Open items, highest priority first.

- **dead_exports: exports referenced nowhere else** — they overstate what each module offers (`admin/src/coding/admin-ui-system-crons.ts`, `agent/scripts/check-lib-resolution.ts`, `plugins/shipwright/scripts/error-patrol/sentry.ts`, `plugins/shipwright/scripts/security-access-control.ts`, `site/src/consts.ts`)
- **pattern:task-store-client-factory: task-store clients constructed inline** — 93 baselined sites instead of one injected client (`admin/src/coding/coding-admin-extension.ts`, `mcp-server/src/start-check.ts`, `mcp-server/src/testing.ts`, `mcp-server/src/tools/context.ts`)
- **missing_readme_section: src subdirectories with TypeScript code have no README.md** — contributors get no orientation for 14 modules (`mcp-server/src/catalog`, `mcp-server/src/oauth`, `mcp-server/src/tools`, `task-store/src/routes`, `agent/src/coding`)

Remaining open items are tracked in the fix tasks.
