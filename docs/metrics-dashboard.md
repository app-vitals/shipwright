# Metrics dashboard UI

> What the server-rendered dashboard shows and how it loads. The service overview is in [metrics.md](./metrics.md).

## Dashboard panels

The dashboard renders commit data in two panels:

- **"PR Commits"** — fleet-wide weighted-average commits per Shipwright PR (weighted by shipwright PR count per repo), broken down by pipeline phase (docs refresh, review patch, CI fix, implementation). Repos with no shipwright PRs or null `avgCommitCount` are excluded from the calculation.
- **"Merged PRs by repo"** — breakdown of merged PRs by repo and origin (shipwright, ci, dependency_bot, human, unknown) as two Chart.js charts: a stacked bar chart (one bar per repo, segments stacked by origin, tooltip shows % of repo total) and a trend line chart (one line per origin over time), plus a repo picker that filters the trend chart when more than one repo has merged PRs in range.

- **"Coverage by repo"** (CVT-3.2) — reads `/metrics/coverage`. A table with one row per repo (lines %, change vs. the previous snapshot in percentage points, last measured date; rows flagged `stale` are dimmed and badged), plus a line trend chart with one point per snapshot within the selected date range and a repo picker (all repos, or one) that restricts the chart to that repo's series. When no snapshots exist, the section shows an empty state explaining that a repo starts reporting when its CI posts a coverage report to the task store (`POST /coverage-snapshots`). Above the table, a repo-health line names the repos with merged PRs in the selected range that have no coverage snapshot (from `noCoverageRepos` on `/metrics/summary`); the line is hidden when every such repo reports coverage. The section is authenticated-only and is omitted entirely from the public read-only dashboard (the page does not fetch `/metrics/coverage` there). The existing per-task "Coverage" panel in Pipeline Quality (reports count and avg delta from `/metrics/summary`) is unchanged.

- **"Readiness by repo"** (RDY-5.1, RDY-15.3) — reads `/metrics/readiness`, next to "Coverage by repo". One row per repo, highest level first, with the level as a bar on a fixed 0 to 5 scale (a Level 0 repo has an empty bar), an arrow showing the level change over the selected date range (1D, 7D, 30D or 90D; changing the range refetches with the matching `changeWindowDays`), and a "stale" marker when the repo was not scored in 7 days, or a "rescore pending" marker (`rescorePending`) when its latest snapshot is from an older catalogue version (`catalogueVersion`) and it is awaiting a re-score; the response's `rescorePendingCount` totals those repos. A repo with no owning system cron enabled for it is not listed. Expanding a repo shows one row per owning cron with its level and exactly one status, each a link: Passing (nothing failing at the cron's next level; links to the docs for that level), In progress (failing with open agent tasks; links to the cron's session for the repo), Waiting on you (failing with a blocked or human-needed task; links to that session), Not started (failing with no task; links to the docs for the failing level) and Cron off (the cron is disabled or the repo is outside its scope; links to that cron on the system-crons page with `?cron=<id>`). For an admin viewer a cron-off row reads "Enable {cron}" or "Add this repo to {cron}"; for others it reads "{cron} is not enabled for this repo; ask an admin"; with no admin base URL configured it is text only. The status is derived in the client script from the summary's per-cron inputs. Each cron-by-level cell is a keyboard-reachable button that opens a popover (Escape or an outside click dismisses it and returns focus to the cell) with that cron's description for the level from `/metrics/readiness/catalogue` and a "Learn more" link to the matching `<cron-id>-level-<n>` anchor on the public system-crons docs page; a Level 0 cell describes Level 1. If the catalogue cannot be loaded the cells stay plain text and the rest of the section is unaffected. Each expanded repo also has a collapsed "Details" table with the column "What's holding this repo back": the check titles and reasons for the checks blocking the repo's next level, a "Show all" control for every failing check, and "All checks passing" when none fail. Above the list a strip of weekly trend chips (one per `trend` week with repos, `YYYY-MM-DD NN%`) is shown and hidden when there are none; a week whose snapshots span older catalogue versions (`catalogueChange`, with `catalogueVersions`) adds a "catalogue change (v2)" label because its percentage is not comparable. The page shows no percentage headline, trend chart, task lists or statistics (the API fields remain). When no repo is listed, the section shows an empty state explaining that a repo starts reporting once the agent-readiness cron has scored it. The section is authenticated-only and is omitted from the public read-only dashboard (the page does not fetch `/metrics/readiness` there). This replaces a separate admin readiness page.

- **"System crons"** (SCM-8.4) — reads `/metrics/system-crons`. One row per registered system cron per account with: Fired (times the cron fired in the range) and Tasks created (tasks the cron created in the range), then the bucket counts from that endpoint: Shipped, Stuck, Failed, Follow-ons (created / shipped), and Other (no-op, in flight, pending). The final Outcome column is a single bar splitting the cron's tasks into Shipped, In flight, Stuck, Failed, No-op and Pending segments (widths from the bucket counts, each segment labelled with its count in a legend beside the bar). Each count links to the admin Tasks table filtered by that count's `filter` params (`owner=all`, `view=table`), made absolute with `METRICS_ADMIN_APP_URL` when set. When the rows span more than one account, each row's name carries its account in parentheses; with a single account it is omitted. The header badge shows the repo count and the `generatedAt` "as of" time. When no crons are registered, the section shows an empty state. The section is authenticated-only and is omitted from the public read-only dashboard (the page does not fetch `/metrics/system-crons` there).

## Light and dark theme

The dashboard (authenticated and public) has a "Dark mode" toggle in the page controls. With no saved choice it follows the system `prefers-color-scheme` setting, and keeps following it as that changes; clicking the toggle saves the choice in `localStorage` under `shipwright-theme`. An inline script in `<head>` sets `data-theme` on `<html>` before first paint, `styles.css` holds both palettes (`:root` and `:root[data-theme="dark"]`, mirrored in `brand/tokens.json` as `color` and `colorDark`), and charts read their legend, tick and grid colours from those variables. The theme is site-wide: the choice is one `localStorage` value shared by every page on the origin. Once the pinned agent platform ships the toolbar toggle (`#vos-theme-toggle`) and the `--vos-*` theme variables, the dashboard hides its own button, lets the toolbar own the choice, and re-colours its charts on the toolbar's `vos-theme-change` event. The Shipwright admin pages (Tasks, Sessions, PRs, Queue & Activity) take their colours from `var(--vos-*, <light fallback>)`, so they render exactly as before on an older platform and follow the theme on a newer one. Until then the dashboard restyles the toolbar in dark itself.

## Quality tab switch

`SHIPWRIGHT_METRICS_QUALITY_TAB_ENABLED` (`true` or `1` is on; anything else, including unset, is off) turns the Quality tab on. It is read once at startup and reaches the app as `MetricsDeps.qualityTabEnabled` (and the same argument of `createPublicMetricsApp`); the chart sets it from `metrics.qualityTab.enabled`. It does not affect recording.

- **Off (default):** `/dashboard?tab=quality` returns 200 and renders Operations with no tab bar, and every Quality route (`/metrics/quality/*`, `/metrics/export/quality/*`) answers 404 to an authenticated caller (an unauthenticated caller gets the usual 401 first).
- **On:** the dashboard shows a tab bar with exactly two links, Operations and Quality (links keep `range` and `account`). The page renders only the active tab: `?tab=quality` renders the Quality container with none of the Operations sections, and `app.js` (which reads `window.__ACTIVE_TAB__`) makes no `/metrics/summary` or `/metrics/trends` request there. The Quality tab holds Pipeline Quality, the feature table and the trends chart (see "Quality sections" below); Operations never renders them, switch on or off. `GET /metrics/quality/status` returns `{ "enabled": true }` and is covered by the route authentication sweep.
- **Public dashboard:** never shows a tab bar. With the switch off its headline row has two tiles (Tasks Completed, Shipwright PRs Merged) and the page has none of the quality sections. With it on, the headline has four tiles (adding CI First-Pass Rate and Clean first review) and the page also shows Pipeline Quality, the feature table and the trends chart for its one repo.

## Quality sections

Pipeline Quality, the feature table ("Feature Breakdown") and the Trends chart live on the Quality tab, not on Operations. They render on the signed-in Quality tab and on the public dashboard only when `SHIPWRIGHT_METRICS_QUALITY_TAB_ENABLED` is on; Operations never renders them, so a deployment with the switch off shows no quality figure anywhere.

- **Pipeline Quality** keeps only detail the perfect-PR section does not state: **CI Fix Attempts** (`avgFixAttempts`), **Simplify Fixes** (`simplifyTotalFixes` and its five categories) and **PR Commits** (commits per PR from `/metrics/merged-prs`). It shows no clean-first-review rate and no CI first-pass rate or count; those two figures are only on the public headline row (switch on).
- **Feature Breakdown** reads `/metrics/features`; **Trends** reads `/metrics/trends`.
- **Perfect PR** (signed-in Quality tab only, first section) reads `/metrics/quality/perfect-pr`: the headline as `perfect/final` (for example `6/10 (60%)`), the three parts (commits, CI, review) each as passed out of known with `unknown` in its own column, the blank-verdict and closed-without-merge counts, and the strict 30-day figure as known-perfect out of known with a "Not yet known" note (PRs whose 30 days have not elapsed are left out). The weekly trend is an inline SVG with two series told apart without colour (solid line with circles for Perfect, dashed line with squares for Missed, each directly labelled at its end), palette colours only, and a collapsible "Weekly data" table listing every value. Release markers are drawn only for releases inside the plotted weeks; an empty `releases` list draws none and raises no error, and no weeks shows an empty state. A failed read shows "Perfect PR: not available." with a Retry button and the rest of the tab is unaffected.
- **Blocked work** (signed-in Quality tab only, directly after Perfect PR) reads `/metrics/quality/blocks`. A **Both / Tasks / PR records** control (default Both) narrows the whole section by re-reading with `subjectKind`. The headline shows blocks started in the range, open now, and the share with a named reason (for example `61/74 (82%) named`), followed by how many tasks are waiting on an earlier task (waiting is not blocked; the line is hidden for PR records). Two inline SVG charts, each with a collapsible data table: blocks started per week (all blocks solid with circles, unnamed dashed with squares, directly labelled), and one bar per category, longest first, labelled with its figure and share, where a switch picks number of blocks or time blocked. A category table shows blocks, open now, median and 90th-percentile duration and total time blocked; a category expands to its reason codes with the expected resolver. Below it are the ten most frequent unnamed reason texts. No blocks in the range shows an empty state; a failed read shows "Blocked work: not available." with a Retry button and the rest of the tab is unaffected. Its **Export CSV** button downloads `/metrics/export/quality/blocks`, which covers tasks and PR records whatever the control says (the file has a `subject_kind` column).
- **Stage by stage** (signed-in Quality tab only; authenticated route) reads `/metrics/quality/stages` and renders six cards: PRD, plan session, dev task, review, patch and ship. Every number has a tooltip stating what is counted and, for a ratio, its numerator and denominator; ratios read like `5/10 (50%)`. A number the API returns as `null` reads "not available" while the rest of the card renders; a failed fetch shows "Stage by stage is not available." with a Retry button.
- **Reviewers** (signed-in Quality tab only; the route is authenticated-only, so the public page never shows it) reads `/metrics/quality/reviewers`: one row per reviewer type with findings per pass, share upheld as `survived/returned` (for example `7/10`), caught alone, also raised by another, and a Ran when configured column that always reads "not available". Findings per pass and share upheld also read "not available" when the API returns `null` (a reviewer that returned nothing). An empty range shows an empty state; a failed fetch shows "Reviewers: not available." with a Retry button and leaves the rest of the tab intact. Its header carries an **Export CSV** button for `/metrics/export/quality/reviewers`, one line per finding.
- **Adherence** (signed-in Quality tab only; authenticated route) reads `/metrics/quality/adherence` and renders one block per command (Dev task, Review, Patch). Each block has a headline `rate` of runs that followed every measured required step, out of runs judged, and a table with one row per step: its title, proof kind, and followed / skipped / unmeasured counts. A skipped count above zero also shows its split, for example `3 (2 with reason, 1 no reason: 1 gave none, 0 nothing recorded)`; the part after the colon splits "no reason" into runs that gave none and runs with nothing recorded, and appears only when that count is above zero. An admin service without that second split shows `3 (2 with reason, 1 no reason)`, and one that sends no split at all shows the bare count. A reason the run stated itself counts as "with reason". A short line (`N runs not judged: run did not finish, or the reviewer list at the time is not known`) appears when `notJudgedRuns` is above zero, and nothing at zero. A note appears when some runs in the range were scored without their task details. A command with no runs reads "No runs in this range". A failed read shows "Adherence: not available." and the rest of the tab is unaffected. The section sits after Reviewers and before Back to the plan, and the public page never shows it.
- **Back to the plan** reads `/metrics/quality/plan` and renders four tables: by planned complexity, by starting point, by planned model (a group with no value reads "None set") and plans that miss most (plans with ten or more tasks, worst share perfect first). The plans table has an **Edited after planning** column that shows `edited/tasks` for each plan, or "not available" when the task store has no summary for it. Every rate shows its numerator and denominator (for example `5/10 (50%)`; no known verdicts reads `0/0`), and a plan with no stamp is labelled "unstamped" with `--` for the stamp fields. It is a staged section on the signed-in Quality tab only (the route is authenticated only). If the read fails the section shows "Back to the plan is not available." with a Retry button and the rest of the tab is unaffected.
- The feature table and the commits-per-PR stats are fetched by their staged sections. The Quality tab makes no `/metrics/summary` or `/metrics/trends` request at first paint. Pipeline Quality's CI fix attempts and simplify figures read the existing `/metrics/summary` route, and Trends reads the existing `/metrics/trends` route, each once, only when its section is scrolled into view (no one-viewport lookahead). The Quality Trends chart draws only the quality series (CI first pass, Clean first review, Simplify fixes); the throughput series stay on Operations. With no data in range the figures show `--` and the chart its empty state. The public page (switch on) fills the same sections from its start-up `/public/metrics/summary` and `/public/metrics/trends` reads, so it adds no lazy request.

## Operations tab: sections and definitions

The Operations tab (authenticated only) shows these sections in order. Each count or figure below is defined by the `/metrics/summary` field named beside it.

| Section | What it shows | Definition |
|---|---|---|
| Headline row | Four tiles. **Shipwright PRs Merged** (`shipwrightPrsMerged`, with `shipwrightPrsMerged7d` beneath, which always covers the last 7 days whatever range is selected); **Tasks Completed** (`tasksCompleted`: tasks that reached `merged`, `done`, `deployed` or `released` in the range); **Created by system crons** (`cronTasksCreated`, with `cronTasksShipped` that shipped a PR; equals the system-crons table sum); **Shipwright share** (`shipwrightShare` = `shipwrightPrsMerged` / `mergedPrsTotal` as a percentage; no value when no PR merged in range) | Operator-only; the public headline is a different four tiles |
| Speed and waiting row | Three tiles, described below | `avgCycleTimeHours`, `avgMergeToDeployedHours` with `mergeToDeployedTasks`, `waitingOnPersonCount` |
| Merged PRs by repo | Stacked bar by origin and a trend line | Merged PRs in range |
| Coverage by repo | Table and trend chart; above it the no-coverage line | `noCoverageRepos`: repos that merged PRs in range and have no coverage snapshot; the line is hidden when there are none |
| Readiness by repo | Level bars, level change, per-cron status | `/metrics/readiness` |
| System crons | Fired and Tasks created columns, bucket counts, and the Outcome bar | `/metrics/system-crons` buckets; the bar splits a cron's tasks into Shipped, In flight, Stuck, Failed, No-op and Pending |
| Efficiency | Cycle time and average estimated hours | `avgCycleTimeHours`, `avgEstimatedHours` |

**Speed and waiting row.** Three tiles, all read from `/metrics/summary`; each has a tooltip stating what is counted:

- **Cycle time**: `avgCycleTimeHours`, the mean hours from task start to merge over tasks completed in the range with a positive duration. It is the same value (one calculation, `avgPositiveCycleHours`) as the Efficiency panel and the trends series.
- **Merge to deployed**: `avgMergeToDeployedHours`, the mean hours from merge to deploy over tasks in the range that have both timestamps, shown with the number of tasks it is based on (`mergeToDeployedTasks`, "based on N tasks"). When no task has both timestamps the tile shows no value (`--`), never `0h`, and says "no tasks with both timestamps".
- **Waiting on a person**: `waitingOnPersonCount`, the tasks waiting on a person right now, linking to the sessions list (`/admin/sessions`, on `METRICS_ADMIN_APP_URL` when set). **Session-scoped limit:** the figure is the count the sessions list shows, so a waiting task with no session is not counted and is not visible on the sessions list. The value always equals the summary field.

The row is authenticated-only. The public surface has no speed row (`waitingOnPersonCount` is `null` there, and `/public/metrics/summary` carries no sessions link). The row is served from the same summary response as the headline, so it adds no request and the page-load budgets (`metrics/e2e/page-load-budget.e2e.ts`) are unchanged.

**CSV exports.** The Operations tab's five exports (`/metrics/export/*`, authenticated only, `404` on the public surface) are listed under the [authenticated routes](./metrics-api.md#authenticated-routes-metrics), with their columns; `/metrics/export/system-crons` uses the same outcome buckets as the Outcome bar.

## Staged section loading

The dashboard (authenticated `/dashboard` and public `/public/dashboard`) does
not fetch every panel up front. Two things load on page load and again on every
refresh and range change: the **summary** (KPI cards, and the Efficiency panel, plus Pipeline Quality
where it is on the page, derived from it) and **trends**. Every other section is
staged through the `SECTION_REGISTRY` in `metrics/src/dashboard/app.js`:

| Section | Endpoint |
|---|---|
| Merged PRs by repo (also feeds the commits-per-PR stats in Pipeline Quality where both are on the page) | `merged-prs` |
| Pipeline Quality commits per PR on the Quality tab (no Merged PRs section there) | `merged-prs` |
| Pipeline Quality CI fix attempts and simplify figures, and the Trends chart, on the Quality tab only (scrolled into view, no lookahead) | `summary`, `trends` |
| Coverage by repo, Readiness by repo, System crons (authenticated only) | `coverage`, `readiness`, `system-crons` |
| Feature breakdown (Quality tab, and the public page with the switch on) | `features` |
| Perfect PR section (signed-in Quality tab only, first section) | `quality/perfect-pr` |
| Blocked work (signed-in Quality tab only, after Perfect PR) | `quality/blocks` |
| Stage cards (signed-in Quality tab only) | `quality/stages` |
| Reviewers table (signed-in Quality tab only) | `quality/reviewers` |
| Adherence (signed-in Quality tab only) | `quality/adherence` |
| Back to the plan (Quality tab only, never the public page) | `quality/plan` |

- **First load on proximity.** An `IntersectionObserver` with
  `rootMargin: "100% 0px"` requests a section the first time it is within one
  viewport height of visible, then stops observing it. Until then the section
  shows a "Loading..." placeholder that holds its approximate final height
  (`--section-min-height`), so nothing below it shifts when it fills in.
  Merged PRs sits directly under the KPI cards, so on any normal viewport it is
  within that margin at page load and loads immediately; sections further down
  wait for scrolling.
- **Refresh and range change refetch only loaded sections.** Never-seen
  sections issue no requests; they load with the then-current range when first
  scrolled near.
- **Per-section supervision.** `createSectionLoader` gives each section its own
  `createLoadSupervisor`, so the generation/abort rules of the main load apply
  per section: a response for a superseded range is aborted and discarded.
- **Error isolation and retry.** A failed section (network error, non-2xx, an
  API `error` body, or a throwing renderer) switches only that section to an
  inline error with a **Retry** button; other sections and the summary/trends
  load are unaffected. Retry is a native `<button>`, so it is reachable with Tab
  and operable with Enter/Space.
- Sections have `data-section` and `data-state` (`idle`, `loading`, `loaded`,
  `error`) attributes. A background refresh of a loaded section keeps its
  content visible rather than reverting to the placeholder.

## See also

- [metrics.md](./metrics.md) — overview, auth and environment.
- [metrics-api.md](./metrics-api.md) — the routes the dashboard reads.
- [metrics-api-responses.md](./metrics-api-responses.md) — response shapes.
