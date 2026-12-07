# Plan: security-audit-phase5-supply-chain-docs

Phase 5 of an external security audit follow-up: scan cadence, supply-chain release tooling and the guidance documents. Home repo `app-vitals/shipwright`; two small tasks land in `app-vitals/agent`. No product spec; scope was agreed in conversation.

## Design

Approach: eleven small tasks, mostly docs and CI, plus one real feature: system-cron definitions become platform-owned and are reconciled from the code defaults.

**System crons (1.1 to 1.4).** System cron definitions are seeded once and then belong to the operator: the boot seed only inserts missing ids, so a changed default (schedule, name, templates) never reaches a deployed task store, and the admin page lets an admin edit the templates. They become platform-owned, like agent system crons:
- System-owned fields (name, schedule, title and description templates, timezone) are re-applied from the code defaults for the default ids at every boot. Operator-owned fields (enabled, repo scope, repos) are never touched. Definitions created through the API, which are not in the defaults, stay user-owned (1.1).
- For default ids the API rejects edits to system-owned fields and the console shows them read-only (1.2, 1.3).
- Timezone is not a setting. Schedules are stored in UTC (existing rows already are, so no migration; the column stays) and the console shows the next run in the viewer's timezone preference (1.2, 1.3).
- The security patrol default becomes daily (1.4). It stays one patrol with every scan tier; splitting the model-driven and posture tiers into a weekly cron is deferred until cost matters. Findings are keyed by rule, repo and ISO week and are upserted, so daily runs in one week are idempotent.

**Image scan (1.5).** The image scan runs daily (05:00 UTC, an hour ahead of the patrol), report-only, with its workflow template and docs. The dependency scan stays weekly: Renovate and Dependabot cover fixable vulnerabilities, and its value is tracking the ones with no patched version.

**Release tooling (1.6).** The chart release stamps the latest release tag into every service's image pin, but `mcp-server` was missing from the release tooling in four places: the pin mapping, the stamp loop, the daily drift check, and the release trigger itself. The trigger gap means an `mcp-server` release never starts a chart publish: `service_for_tag` in `.github/workflows/lib/chart-tag-utils.sh` has no `mcp-server-v*` case, and `on.push.tags` in `.github/workflows/chart-release.yml` omits `mcp-server-v*`. Its committed pin (`mcpServer.image.tag` in `charts/shipwright/values.yaml`) is therefore never updated and Renovate is told to leave it alone. It is added to all four (tag trigger, `service_for_tag` case `mcp-server-v*) echo "mcp-server"`, pin mapping, stamp loop, drift check), with a note on pinning its base image by digest.

**Guidance documents.** `repo-config` now recommends 1 required approval from a separate identity, with more secure and single actor sections (2.1); `SECURITY.md` says only the latest release is supported (2.2); the leak patrol doc gets a transcript retention note naming `cleanupPeriodDays` (2.3); the GitHub App doc states that a public App can be installed by any organization (3.1); the tools help tip warns about unscoped Bash and the web tools (3.2). Default tools are not changed.

**DB, contract paths**: none (`shipwright` has no contract file; no `agent` OpenAPI or schema changes).

## Decision Log
- System crons are platform-owned and reconciled; operators only enable, disable and scope them. Timezone is UTC in the database and a viewing preference in the UI.
- One patrol with all tiers runs daily; the tier split and a CVE-only patrol are deferred until cost optimization.
- Only the image scan goes daily; the dependency scan stays weekly.
- `SECURITY.md` follows the `agent` repository's wording instead of naming versions, because components version independently.
- `mcp-server` is stamped like every other service rather than documented as stale.
- Out of scope here: the PR-time CVE gate, chart vendoring drift (chart work), review-file retention.

## Tasks

| ID | Repo | Title | Depends on | Complexity | Model |
|----|------|-------|------------|-----------|-------|
| 1.1 | shipwright | feat: reconcile system cron definitions from the code defaults at boot | | 3 | sonnet |
| 1.2 | shipwright | feat: make system-owned system cron fields read-only in the API and keep timezone UTC | 1.1 | 3 | sonnet |
| 1.3 | shipwright | feat: show system cron settings read-only with the next run in the viewer's timezone | 1.2 | 3 | sonnet |
| 1.4 | shipwright | feat: run the security patrol daily | 1.1 | 1 | haiku |
| 1.5 | shipwright | ci: run the image scan daily | | 1 | haiku |
| 1.6 | shipwright | ci: trigger chart release on mcp-server tags, stamp its image pin and document its base image | | 3 | sonnet |
| 2.1 | shipwright | docs: rewrite the repo-config approval guidance | | 3 | sonnet |
| 2.2 | shipwright | docs: update the SECURITY.md supported versions | | 1 | haiku |
| 2.3 | shipwright | docs: add a transcript retention note to the leak patrol doc | | 1 | haiku |
| 3.1 | agent | docs: note that a public GitHub App can be installed by any organization | | 1 | haiku |
| 3.2 | agent | feat: warn about unscoped Bash and the web tools in the tools help tip | | 2 | haiku |

## Dependency Map

```
[START]
  ├─ 1.1 ─┬─ 1.2 ─ 1.3
  │       └─ 1.4
  └─ 1.5  1.6  2.1  2.2  2.3  3.1  3.2   (no deps)
```

## Breaking Change Safety

- 1.2 starts rejecting edits to default system crons through the API (a documented behavior until now) and timezone values other than UTC; 1.1 and 1.3 remove the console path for the same edits. Existing rows are already UTC; the reconcile corrects drift on the next boot.
- 1.4 changes how often the patrol runs for every deployment that has it enabled (more model usage); the schedule reaches existing definitions through 1.1.
- 1.6 makes an `mcp-server` release tag trigger a chart publish, and the published chart pin `mcpServer.image.tag` to its latest release.
- Safe to deploy standalone: yes for every task; 1.2 and 1.4 are ordered after the reconcile, and 1.3 after 1.2.
