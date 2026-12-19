<!-- GENERATED FILE — do not edit by hand. -->
<!-- Produced by scripts/generate-mcp-docs.ts from mcp-server/src/tools/registry.ts. -->
<!-- Regenerate with: bun run generate:mcp-docs -->

# MCP Server Tool Reference

Read-only tools served by `@shipwright/mcp-server`, taken from the tool registry
(`mcp-server/src/tools/registry.ts`). See [architecture.md](./architecture.md#mcp-server)
for how the server is wired.

## `accounts_list`

List the accounts you may see, with id and name. Use the id or exact name as the `account` input of other tools.

- **Inputs:** None
- **Row fields:** `id`, `name`
- **Example question:** Which accounts can I look at?

## `metric_get`

Read one Shipwright metric by id (see metrics_catalog), for a period, optionally per account or repo, grouped, or compared with the previous period. Returns the upstream figures, the comparison when requested, and what the metric means. Filters the metric does not support are rejected with the list it supports.

- **Inputs:** 
  - `metric` (string, required): Metric id from metrics_catalog, e.g. `perfect-pr`.
  - `account` (string, optional): Account id or exact account name (case-insensitive). Omit for every account you may see.
  - `repo` (array, optional): One or more repositories as org/repo.
  - `period` (string, optional, one of `today`, `7d`, `30d`, `90d`): Preset window ending today: today, 7d, 30d or 90d. Mutually exclusive with from/to.
  - `from` (string, optional): Start date (YYYY-MM-DD, reporting time zone). Use with `to`.
  - `to` (string, optional): End date (YYYY-MM-DD, reporting time zone). Use with `from`.
  - `groupBy` (string, optional): Grouping or bucket for metrics that offer one (see `buckets` in metrics_catalog), e.g. `day` or `week`.
  - `compare` (string, optional, one of `previous`): `previous` compares with the equal-length period immediately before.
- **Row fields:** `metric`, `figures`, `comparison`
- **Example question:** How does our perfect-PR rate this week compare with last?

## `metrics_catalog`

List the metrics Shipwright can report, with what each means, its unit, the filters and groupBy choices it supports, and what it depends on. Use this first to find the right metric id for `metric_get`. Pass `search` to narrow by a word in the id, title or meaning.

- **Inputs:** 
  - `search` (string, optional): Optional word to match, case-insensitive, against metric id, title and meaning.
- **Row fields:** `id`, `title`, `meaning`, `unit`, `filters`, `buckets`, `graphed`, `dependencies`
- **Example question:** Which metrics can you tell me about pull requests?

## `whoami`

Say who you are signed in as (email, admin flag), which accounts can be read, the server version, and which optional data is available. email and isAdmin are null until the server can identify the calling user (see notes); accounts are those the server's service credential can read, or null if they could not be fetched (see notes). optionalData.qualityMetrics is true when the Quality metrics are switched on; optionalData.oneShotEvidence is true when pull requests carry the one-shot-evidence `verdictOutcome` field. A null value means it could not be determined (see notes). Call this first to learn what other tools can answer.

- **Inputs:** None
- **Row fields:** `email`, `isAdmin`, `accounts`, `serverVersion`, `optionalData.qualityMetrics`, `optionalData.oneShotEvidence`
- **Example question:** Who am I signed in as, and what can I ask about?
