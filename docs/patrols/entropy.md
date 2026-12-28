# Entropy patrol

Open items, highest priority first.

- **pattern:handler-authz-in-service: access checks still live in handlers** — 4 baselined sites should move into services (`admin/src/coding/admin-ui-sessions-list.ts`, `metrics/src/api.ts`)
- **pattern:route-default-deny: route registrations outside default-deny** — 3 baselined registrations are not checked as protected routes (`metrics/src/api.ts`, `metrics/src/lib/api-utils.ts`)
- **pattern:secret-compare-constant-time: secret-like values compared directly** — 4 baselined comparisons; the pattern file records why none can be timed by a caller (`mcp-server/src/start-check.ts`, `mirror/images.ts`, `task-store/src/main.ts`)
- **dead_exports: exports referenced nowhere else** — they overstate what each module offers (`admin/src/coding/admin-ui-system-crons.ts`, `agent/scripts/check-lib-resolution.ts`, `plugins/shipwright/scripts/error-patrol/sentry.ts`, `plugins/shipwright/scripts/security-access-control.ts`, `site/src/consts.ts`)
- **pattern:task-store-client-factory: task-store clients constructed inline** — 93 baselined sites instead of one injected client (`admin/src/coding/coding-admin-extension.ts`, `mcp-server/src/start-check.ts`, `mcp-server/src/testing.ts`, `mcp-server/src/tools/context.ts`)
- **pattern:shipwright/client-factory: clients constructed inline** — 47 baselined sites, all to be reached through a factory (`mcp-server/src/tools/chat/chat-tools.smoke.test.ts`, `task-store/src/routes/adherence-facts.smoke.test.ts`, `task-store/src/routes/block-episodes.smoke.test.ts`)
- **pattern:least-privilege-tokens: wildcard scopes** — 3 baselined grants; the pattern file records why each exists (`metrics/src/api.ts`, `task-store/src/auth.ts`)
- **missing_readme_section: src subdirectories with TypeScript code have no README.md** — contributors get no orientation for 14 modules (`mcp-server/src/catalog`, `mcp-server/src/oauth`, `mcp-server/src/tools`, `task-store/src/routes`, `agent/src/coding`)

Remaining open items are tracked in the fix tasks.
