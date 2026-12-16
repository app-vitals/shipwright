<!-- shipwright: session=metrics-operations-tab repos=app-vitals/shipwright spec=0001 -->
# Metrics Dashboard: Operations Tab — Product Specification

**Date**: 2026-12-11
**Session**: metrics-operations-tab
**Repos**: app-vitals/shipwright
**Status**: Draft

## Overview

The metrics dashboard serves two purposes: telling operators how much work Shipwright is
processing and how healthy their repos are, and showing where the agents' process loses
quality. This spec reorganises the signed-in dashboard around the first purpose as an
**Operations** tab, which is the default view. It corrects metrics whose labels do not match
what they compute, removes cost and token usage, adds the operational numbers that are stored
but not shown, and lets an operator export the rows behind each chart. A second tab for
quality is added by a later spec; this one leaves the place for it.

## Problem Statement

- Several numbers on the page are mislabelled. "Review SHIP IT Rate" divides approved PRs by
  every PR in range, including PRs never reviewed. "CI Gates" counts tasks, not CI runs. "Avg
  actual hours" is elapsed time, not effort. Two tiles are hardcoded blank. A coverage panel
  reads a per-task value almost nothing writes and is unrelated to the coverage table beside
  it.
- Cost and token figures are not trustworthy and should not be shown.
- Operational facts the system already has are missing from the page: how many tasks system
  crons created, how often each cron fired, how long a merged change takes to deploy, how much
  work is waiting on a person, and which repos report no coverage.
- An operator who wants to analyse the data cannot get the rows behind a chart without calling
  the API by hand.
- The page has no structure for a second audience, so quality metrics and operational metrics
  are mixed in one scroll.

## Users & Context

- **Operators** of a Shipwright deployment, signed in to the admin console. They want to know
  how much work shipped, what the autonomous crons produced, whether repos are covered and
  ready, and what is waiting on them. Account owners and members see their own account; a
  platform admin can view one account or all.
- **Anyone analysing the data** in a spreadsheet, who needs the underlying rows.
- **Visitors to the public read-only dashboard**, which shows one repo's results as evidence
  of what the agents deliver. It is served by the same page template, script and API handlers,
  and it stays. It gets the corrected metrics, keeps its own headline row, loses its cost
  section, and gains none of the operator sections.

---

## Features

### Feature 1: Tab structure with Operations as the default

**Priority**: High
**Description**: The dashboard becomes a set of tabs decided by the server. Operations is the
only tab this spec provides and is the default. The structure lets a later spec add a second
tab without reworking the page.

**User Stories**:
- As an operator, I want the dashboard to open on the operational view, so that I see
  throughput and repo health first.

**Requirements**:
- The server decides which tabs are available and which is active. The active tab is selected
  by a `tab` query parameter; a missing, unknown or unavailable value shows Operations.
- Only the active tab's content is rendered by the server.
- When only one tab is available, no tab bar is shown.
- When more than one is available, the tab bar is shown and each tab is a link that keeps the
  selected account and date range.
- The selected date range is carried in the URL, so it survives a reload and a tab change.
- The public dashboard never shows a tab bar.

**Acceptance Criteria**:
- [ ] `/dashboard` with no `tab` parameter renders the Operations content and no tab bar
- [ ] `/dashboard?tab=unknown` returns 200 and renders the Operations content
- [ ] The page-rendering function accepts a list of available tabs; a unit test renders it with two tabs and asserts a tab bar with two links, each preserving `account` and `range`
- [ ] With one available tab the rendered HTML contains no tab bar element
- [ ] Choosing a date range updates the URL, and reloading the page keeps that range selected
- [ ] The public dashboard's rendered HTML contains no tab bar
- [ ] The dashboard page-load budget tests pass

**Technical Considerations**: The account selector already works by reloading the page with a
query parameter; tabs should follow the same pattern. Rendering only the active tab avoids the
known problems of hidden panels: sections lazy-load when they scroll into view, which never
fires for a hidden element, and charts sized inside a hidden container get zero size. The
shared toolbar has no tab concept, so the tab bar belongs in the page. The date range is held
in memory only today.

**Source Map**:
- `app-vitals/shipwright`: `metrics/src/dashboard/dashboard-page.ts` — tab list option, tab bar, panel wrapper
- `app-vitals/shipwright`: `metrics/src/api.ts` — read `tab` in the dashboard handler; pass available tabs at each render call site
- `app-vitals/shipwright`: `metrics/src/dashboard/app.js` — date range in the URL
- `app-vitals/shipwright`: `metrics/src/dashboard/styles.css` — tab bar styles using existing palette variables
- `app-vitals/shipwright`: `metrics/src/dashboard/__snapshots__/dashboard-page.unit.test.ts.snap` — updated
- `app-vitals/shipwright`: `metrics/e2e/dashboard.e2e.ts` — range and tab preserved across navigation

**Testing Strategy**: Layer: unit — tab markup is a pure render. Smoke for the route's handling of `tab`. E2E for range persistence.

---

### Feature 2: Corrected metrics

**Priority**: High
**Description**: Every number on the page says what it is, and states what it counts out of
what. Numbers that cannot be computed are removed.

**User Stories**:
- As an operator, I want each metric's label and tooltip to match its calculation, so that I
  can trust and explain the number.

**Requirements**:
- **Clean first review** replaces "Review SHIP IT Rate", "Total reviews", "SHIP IT" and
  "Review Iterations", including the review column of the feature table. It is: among merged
  Shipwright-origin PRs in range that Shipwright reviewed, the share that had no patch cycle.
- "CI Gates" and "Total gates" become **Tasks with a CI result**; the first-pass rate is kept.
- "Avg actual hours" becomes **Cycle time (start to merge)**. One calculation is used
  everywhere, ignoring zero and negative durations; the duplicate is removed.
- The Pipeline Quality "Coverage" panel (reports and average delta) is removed. The coverage
  by repo section is unaffected.
- "Avg retries" and "Avg files changed" are removed, together with every other value the API
  returns that is hardcoded to null.
- Simplify Fixes shows totals for the headline and for each of the five categories.
- The Tasks Completed caption and tooltip describe what is counted: tasks that reached merged,
  done, deployed or released in the range.
- Every ratio shows its numerator and denominator beside or under the value, and every
  tooltip says in plain words what is counted and out of what.
- Pipeline Quality, the feature table and the trends chart stay on Operations, with these
  corrections, until the quality tab exists.

**Acceptance Criteria**:
- [ ] The summary API returns clean-first-review numerator and denominator computed over merged Shipwright-origin PRs with at least one review cycle; a PR with a patch cycle is in the denominator and not the numerator
- [ ] An open PR, a PR of another origin, and a merged PR that was never reviewed are each excluded from the clean-first-review denominator (integration test with recorded data)
- [ ] The strings "SHIP IT", "Total gates", "Avg actual hours", "Avg retries", "Avg files changed" and "shipwright_task_completed events" do not appear in the rendered page
- [ ] The summary and trends API responses contain no field that is always null
- [ ] The Simplify Fixes category values sum to the Simplify Fixes total for the same range
- [ ] Each ratio tile renders its numerator and denominator in the page
- [ ] The cycle time shown in the speed row and the feature table's hours column are produced by the same function (unit test)
- [ ] The summary response schema test is updated and passes with the renamed and removed fields

**Technical Considerations**: The summary, trends and features handlers are shared with the
public dashboard, so field renames change its responses too. Removing response fields is a
breaking change for anything else that reads the summary; the bundled demo page under the
plugin's references uses the old labels. The trend series for reviews must change with the
headline so the drill-down chart matches. The PR read already carries origin, state, review
cycles and patch cycles.

**Source Map**:
- `app-vitals/shipwright`: `metrics/src/dashboard/dashboard-page.ts` — labels, captions, tooltips, removed panels and tiles
- `app-vitals/shipwright`: `metrics/src/dashboard/app.js` — render functions and the metric registry
- `app-vitals/shipwright`: `metrics/src/api.ts`, `metrics/src/schemas.ts` — response fields
- `app-vitals/shipwright`: `metrics/src/providers/task-store-provider.ts` — summary, trends and feature computations; hardcoded nulls
- `app-vitals/shipwright`: `metrics/src/api.ship-it-rate.smoke.test.ts`, `metrics/src/providers/task-store-provider.ship-it-rate.integration.test.ts` — replaced by clean-first-review tests
- `app-vitals/shipwright`: `metrics/e2e/dashboard.e2e.ts` — label and panel tests, including the public dashboard cases
- `app-vitals/shipwright`: `plugins/shipwright/references/metrics-dashboard-demo.html` — stale labels
- `app-vitals/shipwright`: `docs/metrics.md` — metric definitions

**Testing Strategy**: Layer: integration — the calculations run over recorded task-store data. Unit for labels and markup. Smoke for the response contract. E2E for the drill-down.

---

### Feature 3: Remove cost and token usage

**Priority**: High
**Description**: Neither the signed-in dashboard nor the public dashboard shows cost or token
figures, and the code that served them is deleted.

**User Stories**:
- As an operator, I do not want to see figures that cannot be trusted.

**Requirements**:
- Remove the Token Usage section: its tiles, the by-agent table, the trend chart and its
  toggles.
- Remove the tokens API route, its response schema, its query kinds, and the client call that
  reads chat token usage, with their fixtures and tests.
- Remove the queue API route, which no page uses.
- Remove the public dashboard's Cost Efficiency section, the cost-efficiency API route on
  both the signed-in and public surfaces, its query kind, and the pricing import it alone
  uses.
- Keep the PR outcomes route and the cron-run statistics read it depends on.
- Documentation no longer describes token or cost metrics for either dashboard.

**Acceptance Criteria**:
- [ ] The rendered signed-in dashboard contains no Token Usage section, no cost tile and no element with a token or cost metric key
- [ ] A request to the tokens route returns 404
- [ ] A request to the queue route returns 404, on both the signed-in and public surfaces
- [ ] The rendered public dashboard contains no Cost Efficiency section and no cost figure
- [ ] A request to the cost-efficiency route returns 404, on both the signed-in and public surfaces
- [ ] No file under `metrics/src` imports the pricing helpers
- [ ] The PR outcomes route returns the same response as before for the same recorded data
- [ ] The metrics service makes no request to the chat token usage endpoint (asserted against the recorded client)
- [ ] The route authorisation sweep test passes with the removed routes dropped from its list
- [ ] `docs/metrics.md` lists none of the tokens, queue and cost-efficiency routes

**Technical Considerations**: The cron-run statistics read has three consumers: the token
kinds and the cost-efficiency kind (both removed here) and PR outcomes (kept), so the read and
its client stay, serving PR outcomes only. The pricing helpers come from a package and are
imported only by the cost-efficiency code, so the import goes with it. The cost section is the
only public section that is not narrowed to the public repo. The internal API key and the
chart values that pass it are still needed by the accounts client. Some table styles carry a
token-related name but are reused by other tables and must not be deleted with the token code.

**Source Map**:
- `app-vitals/shipwright`: `metrics/src/dashboard/dashboard-page.ts` — token section and public cost section removed
- `app-vitals/shipwright`: `metrics/src/dashboard/app.js` — token and cost render, charts, toggles and registry entries removed
- `app-vitals/shipwright`: `metrics/src/dashboard/styles.css` — cost-section styles removed
- `app-vitals/shipwright`: `metrics/src/api.ts`, `metrics/src/schemas.ts` — tokens, queue and cost-efficiency routes and schemas removed on both surfaces
- `app-vitals/shipwright`: `metrics/src/metrics-provider.ts`, `metrics/src/providers/task-store-provider.ts` — token, queue and cost-efficiency query kinds removed; pricing import removed
- `app-vitals/shipwright`: `metrics/src/providers/cost-efficiency.integration.test.ts` — deleted
- `app-vitals/shipwright`: `metrics/src/lib/admin-metrics-client.ts` — chat token usage call removed
- `app-vitals/shipwright`: `metrics/src/providers/task-store-recorded.ts`, `metrics/src/fixtures/`, `metrics/e2e/test-server.ts` — doubles and fixtures
- `app-vitals/shipwright`: `metrics/src/api.tokens-phase.smoke.test.ts` — deleted; other token assertions trimmed
- `app-vitals/shipwright`: `docs/metrics.md`, `docs/agent-key-files.md` — updated

**Testing Strategy**: Layer: smoke — the removed routes and the unchanged PR outcomes route are HTTP contracts. Unit for the page markup.

---

### Feature 4: Operations content

**Priority**: High
**Description**: Operations shows how much work is flowing, how healthy the repos are, what
the system crons produced, and how fast work moves and what it is waiting on.

**User Stories**:
- As an operator, I want to see how many pull requests Shipwright merged in the last 7 days
  whatever range I am looking at, so that I always have the weekly throughput in view.
- As an operator, I want to see how many tasks were created by system crons, so that I know
  how much work started with no person involved.
- As an operator, I want to see what is waiting on a person right now, so that I can unblock it.

**Requirements**:
- **Headline row**, four values: Shipwright PRs merged in the selected range with the last-7-days
  figure alongside; tasks completed; tasks created by system crons with how many shipped a
  PR; and Shipwright's share of all merged PRs.
- **Merged PRs**: per day by who opened the PR, and by repo (existing).
- **Repo health**: coverage by repo and readiness by repo (existing), plus a line naming the
  repos that merged PRs in range and report no coverage.
- **System crons**: the existing table gains how many times each cron fired and how many
  tasks it created, and a bar showing what happened to those tasks. The bar has a text legend
  and each segment's value is readable without relying on colour.
- **Speed and waiting**, three values: cycle time from start to merge; time from merge to
  deployed, shown with the number of tasks it is based on; and work waiting on a person now.
- "Waiting on a person" uses the same definition as the admin console's sessions view, so the
  two always agree, and links to the list.
- The headline number for tasks created by system crons equals the sum of the table's "tasks
  created" column for the same range and account.
- The headline row does not break the page-load budget.
- The public dashboard keeps its own headline row of four, corrected: tasks completed, CI
  first-pass rate, Shipwright PRs merged, and clean first review, all for the public repo.
- None of the sections added here appear on the public dashboard.
- Page order: headline row, merged PRs, repo health, system crons, speed and waiting, then the
  retained Pipeline Quality, feature table and trends.

**Acceptance Criteria**:
- [ ] The headline row renders four tiles; the 7-day figure does not change when the selected range changes
- [ ] Shipwright's share is the merged Shipwright-origin PR count divided by all merged PRs in range, and the tile shows both counts
- [ ] The system crons table renders a "fired" and a "tasks created" value for every cron row, each linking to the list of tasks behind it
- [ ] The sum of "tasks created" across the table equals the headline value for the same range and account (integration test)
- [ ] The outcome bar renders a legend with a text label for every segment, and uses only existing palette variables
- [ ] A repo with merged PRs in range and no coverage snapshot is named in the no-coverage line; a repo with a snapshot is not
- [ ] Merge-to-deployed is computed only from tasks with both timestamps, and the tile shows how many tasks that is; with none, the tile shows no value rather than zero
- [ ] The waiting-on-a-person count equals the number of waiting tasks returned by the sessions waiting list for the same account (integration test)
- [ ] The rendered public dashboard's headline row has exactly four tiles: tasks completed, CI first-pass rate, Shipwright PRs merged and clean first review
- [ ] The rendered public dashboard contains none of the sections added by this feature
- [ ] The page-load budget tests pass

**Technical Considerations**: The system-crons response already carries fires and tasks
created per cron, each with the filter for its drill-down list. The 7-day figure needs one
extra windowed read. The headline values for cron tasks and Shipwright's share can be derived
from data other sections load later; to keep the row from filling in late, the summary should
carry them. Deploy time is a task column that the dashboard's projected read does not fetch
today; adding it widens every windowed read, which the page-load budgets cover. The task
store's waiting definition is a blocked task, or a task needing a person with no unmet
dependency, or a task whose PR is blocked; it is exposed through the sessions list, for which
the metrics client has no method yet. Whether a waiting task with no session is visible
through that list is unverified. Colours come from the dashboard's palette variables; the
style tests reject hard-coded colours.

**Source Map**:
- `app-vitals/shipwright`: `metrics/src/dashboard/dashboard-page.ts` — headline row, no-coverage line, cron columns and bar, speed row, section order
- `app-vitals/shipwright`: `metrics/src/dashboard/app.js` — render functions for the above
- `app-vitals/shipwright`: `metrics/src/dashboard/styles.css` — outcome bar
- `app-vitals/shipwright`: `metrics/src/api.ts`, `metrics/src/schemas.ts` — summary fields
- `app-vitals/shipwright`: `metrics/src/providers/task-store-provider.ts` — headline, deploy time and waiting computations
- `app-vitals/shipwright`: `metrics/src/lib/task-store-client.ts` — deploy time in the task read; sessions waiting read
- `app-vitals/shipwright`: `metrics/src/providers/task-store-recorded.ts`, `metrics/src/fixtures/` — doubles and fixtures
- `app-vitals/shipwright`: `metrics/e2e/page-load-budget.e2e.ts` — budgets
- `app-vitals/shipwright`: `docs/metrics.md` — sections and definitions

**Testing Strategy**: Layer: integration — the new values are computed over recorded task-store data. Unit for markup and the client-side joins. Smoke for the summary contract. E2E for page-load budgets.

---

### Feature 5: CSV export for each chart or metric group

**Priority**: Medium
**Description**: Each chart or metric group has its own export button that downloads a CSV of
the rows behind it, for the selected account and date range.

**User Stories**:
- As an operator, I want to download the pull requests behind the merged-PRs chart, so that I
  can analyse them in a spreadsheet.

**Requirements**:
- Five exports, each its own file:

  | Group | One line per | Columns include |
  |---|---|---|
  | Merged PRs | Merged PR | repo, number, title, who opened it, author, merged time, linked task |
  | Headline counts and speed | Completed task | id, title, session, repo, source, status, model, complexity, started, PR opened, merged and deployed times, PR number |
  | System crons | Cron-created task | cron, repo, outcome, PR number, created time |
  | Coverage by repo | Coverage snapshot | repo, commit, lines, branches and functions covered and total, measured time |
  | Readiness by repo | Repo and failing check | repo, level, check, owning cron; a repo with no failing check has one line with its level |

- The file holds rows, not the plotted summary. There is no row cap; the date range applies.
- Exports are for signed-in users. A request authenticated only by an API key is refused.
- Account scope follows the account picker. A platform admin exporting all accounts gets an
  account column.
- Exports read fresh data, not the dashboard's cached reads.
- The file is written as rows are read, not assembled in memory first.
- Text cells are escaped for CSV. A text cell that starts with a character a spreadsheet
  treats as a formula is neutralised; numeric cells are not altered.
- The file name states the group, the account and the date range.
- No export button appears on the public dashboard, and the export routes are not served there.

**Acceptance Criteria**:
- [ ] Each of the five groups has an export button, and clicking it downloads a file whose name contains the group, account and range
- [ ] An export request with a valid session returns `text/csv` with an attachment disposition and a header row
- [ ] An export request with only a bearer API key is refused with 401 or 403
- [ ] An account member's export contains only rows from their account; requesting another account returns 403
- [ ] A platform admin's all-accounts export includes an account column; a single-account export does not
- [ ] A title containing a comma, a double quote and a newline round-trips through a CSV parser unchanged (unit test)
- [ ] A text cell beginning with `=`, `+`, `-` or `@` is neutralised in the output, and a negative number in a numeric column is left as is (unit test)
- [ ] An export spanning more than one page of task-store results contains every row exactly once (integration test)
- [ ] An export with no rows returns the header row only
- [ ] The export routes are covered by the route authorisation sweep test
- [ ] The public surface returns 404 for every export route

**Technical Considerations**: No CSV code exists in the repo. The metrics API accepts a
session cookie or a bearer key and then applies account scoping; putting the export routes
under the metrics API gives them the scoping, with an added check that a session is present
(and the same bypass the dashboard uses in offline and dev-auth modes). The task-store list
endpoints page by cursor and allow large pages only with a field projection; the dashboard's
projections omit titles and several export columns, and exports should use their own field
list so dashboard reads do not grow. The read cache is small and shared, so exports bypass it;
an export can therefore differ from the chart on screen by a few rows. The service has no
streaming today and buffers every page; an export needs a page-at-a-time reader. An error after
the first bytes cannot change the response status, so the file must end in a way that makes
truncation evident. Titles originate outside the deployment and must be treated as untrusted.
The stored readiness summary lists failing checks only, which is why the readiness export is
by failing check.

**Source Map**:
- `app-vitals/shipwright`: `metrics/src/api.ts` — export routes, session-required guard
- `app-vitals/shipwright`: `metrics/src/lib/task-store-client.ts` — export field lists and a page-at-a-time reader
- `app-vitals/shipwright`: `metrics/src/metrics-provider.ts`, `metrics/src/providers/task-store-provider.ts`, `metrics/src/providers/task-store-recorded.ts` — export seam and its double
- `app-vitals/shipwright`: `metrics/src/lib/` — new CSV helper
- `app-vitals/shipwright`: `metrics/src/lib/system-cron-buckets.ts` — reuse the outcome classification
- `app-vitals/shipwright`: `metrics/src/dashboard/dashboard-page.ts`, `metrics/src/dashboard/app.js`, `metrics/src/dashboard/styles.css` — export buttons
- `app-vitals/shipwright`: `metrics/src/route-auth-sweep.smoke.test.ts` — new routes
- `app-vitals/shipwright`: `metrics/e2e/dashboard.e2e.ts` — download
- `app-vitals/shipwright`: `docs/metrics.md` — export routes and columns

**Testing Strategy**: Layer: smoke — authentication, scoping, headers and body are route contracts. Unit for CSV escaping. Integration for paging. E2E for the download.

---

### Feature 6: Defects fixed along the way

**Priority**: Low
**Description**: Four small defects in the current dashboard, found while tracing its code.

**User Stories**:
- As an operator, I want the one-day view to show hours and the ninety-day view to show weeks,
  as the page already asks for.

**Requirements**:
- The trends route honours the requested grouping: hourly, daily or weekly.
- The age of an open PR, used to decide whether cron-created work is stuck or in flight, is
  measured from the PR's creation time on GitHub when known, not from when the task store
  first recorded it.
- A tile responds to a click only if it has a trend to show; tiles with none are not presented
  as clickable.
- The unserved dashboard HTML file and the orphaned snapshot file are deleted.

**Acceptance Criteria**:
- [ ] A trends request with hourly grouping returns hour buckets, and one with weekly grouping returns week buckets (integration test)
- [ ] A PR whose GitHub creation time is more than 24 hours ago, but whose task-store record is newer, is classified as stuck (unit test)
- [ ] Every element in the rendered page that carries a metric key has an entry in the metric registry (unit test)
- [ ] `metrics/src/dashboard/index.html` and the orphaned queries snapshot no longer exist, and the test that read the HTML file passes without it

**Technical Considerations**: The handler already parses and forwards the grouping; the
provider ignores it. Day and week bucket helpers exist; an hour bucket in the dashboard's
timezone does not. Weekly buckets at ninety days change the length of every drill-down series.
The PR read does not fetch the GitHub creation time today; the PR outcomes time-to-merge uses
the same wrong field and should use the same fix.

**Source Map**:
- `app-vitals/shipwright`: `metrics/src/providers/task-store-provider.ts` — trends grouping; time to merge
- `app-vitals/shipwright`: `metrics/src/lib/system-cron-buckets.ts`, `metrics/src/lib/task-store-client.ts` — PR creation time
- `app-vitals/shipwright`: `metrics/src/dashboard/dashboard-page.ts`, `metrics/src/dashboard/app.js` — metric keys and registry
- `app-vitals/shipwright`: `metrics/src/dashboard/index.html`, `metrics/src/__snapshots__/queries.integration.test.ts.snap` — deleted
- `app-vitals/shipwright`: `metrics/src/dashboard/no-external-scripts.unit.test.ts` — drop the deleted file

**Testing Strategy**: Layer: unit — bucket classification and the registry check are pure. Integration for trends grouping.

---

## Technical Constraints

- The metrics service stays stateless and depends only on the task store and the admin
  service, as today.
- The dashboard page-load budgets and the rule that only the summary and trends load before
  scrolling must keep passing, or be updated with a stated reason.
- No hard-coded colours outside the palette blocks; charts read colours from the theme so dark
  mode works.
- The page template, script and handlers are shared with the public dashboard, which stays.
  It gets the corrected labels and loses the same removed panels; it keeps its own headline
  row; it gains no operator section, no tab bar and no export; and it shows no cost figure.
  Everything it shows remains narrowed to the public repo.
- Account scoping applies to every new value and every export exactly as it does to existing
  reads.
- This repository is public: labels, fixtures and test data use made-up names.
- Test isolation rules apply: injected clock, recorded clients, no module mocks and no global
  overrides.
- `docs/metrics.md` is updated in the same change as each behaviour it describes.

## Scope

**In Scope**:
- The tab structure, with Operations as the only tab.
- Corrections to existing metrics and removal of those that cannot be computed.
- Removal of cost and token usage from both dashboards, including the public Cost Efficiency
  section, and of the unused queue route.
- New Operations content: headline row, no-coverage line, cron columns and outcome bar, speed
  and waiting.
- Five CSV exports.
- Four defect fixes.

**Out of Scope**:
- The quality tab and the setting that enables it.
- Removing or redesigning the public dashboard beyond the changes stated here.
- Removing or changing the PR outcomes route.
- Fixing the stored cost and token data.
- A blocked-rate metric.
- Moving dashboard tooltips into the admin console's help catalogue, or adding a docs-site
  entry or reel for the dashboard.
- New data recording of any kind.
- Change-failure metrics such as reverts or rollbacks.

## Priorities & Sequence

Feature 3 (removal) and Feature 2 (corrections) come first: they shrink and stabilise the page
the other features build on. Feature 1 (tabs) and Feature 6 (defects) are independent of the
rest. Feature 4 (content) follows Features 2 and 3, since it reuses the corrected cycle time
and rearranges the page. Feature 5 (exports) follows Feature 4, because its buttons attach to
the final sections, though its routes and CSV helper can be built in parallel.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| Tab structure | unit | Tab markup is a pure render; the route's `tab` handling is covered by smoke |
| Corrected metrics | integration | Calculations run over recorded task-store data |
| Remove cost and token usage | smoke | Removed and retained routes are HTTP contracts |
| Operations content | integration | New values computed over recorded data; budgets covered by e2e |
| CSV export | smoke | Authentication, scoping, headers and body are route contracts; escaping covered by unit |
| Defects | unit | Classification and registry checks are pure; trends grouping covered by integration |

## Resolved Decisions

- **Sections not in the Operations design**: Pipeline Quality, the feature table and the trends chart stay on Operations, corrected, until the quality tab exists. — Rationale: Removing them now would take those numbers off the dashboard until a later spec ships.
- **Tab bar with one tab**: Hidden. — Rationale: A single tab gives the reader nothing to choose and looks unfinished.
- **How tabs are selected**: A query parameter read by the server, which renders only the active tab. — Rationale: Matches the account selector and avoids lazy-loading and chart-sizing problems with hidden panels.
- **Date range in the URL**: Added. — Rationale: A tab change reloads the page; without it the range would reset.
- **The public dashboard**: Kept. It gets the corrected labels and removed panels, keeps its own headline row (tasks completed, CI first-pass rate, Shipwright PRs merged, clean first review), and gains no operator section, tab bar or export. — Rationale: Its purpose is to show evidence of what the agents deliver, and first-pass CI and clean first review are that evidence; the operator headline includes a system-cron number that is not narrowed to one repo.
- **The public Cost Efficiency section**: Removed, with its route and code. — Rationale: Cost is shown nowhere; this section was built on figures that are not trusted and was the only public section not narrowed to the public repo.
- **Cost and token removal boundary**: Everything either dashboard shows or serves for tokens and cost is deleted; the PR outcomes route and the cron-run statistics read behind it stay. — Rationale: PR outcomes compares results across versions of the agents' instructions and is needed by the later quality work.
- **Queue route**: Removed. — Rationale: No page has used it since its section was removed.
- **Clean first review**: Merged Shipwright-origin PRs that Shipwright reviewed, with no patch cycle. — Rationale: A merged PR's history is final, so the number does not drift; an open PR would count as clean until it is patched.
- **Simplify Fixes unit**: Totals everywhere. — Rationale: Chosen as the default because the headline is already a total. _(Can be revisited before plan-session.)_
- **Cycle time**: One calculation, ignoring zero and negative durations. — Rationale: Two slightly different versions exist; the stricter one avoids bad timestamps skewing the mean.
- **Blocked rate**: Not shown. — Rationale: The existing value mixes a date range with a snapshot of the present; a correct version needs task history and is left for later. Waiting on a person covers the operational need.
- **Waiting on a person**: The definition used by the sessions view. — Rationale: One definition across the console. Known gap, unverified: a waiting task with no session may not be counted.
- **Merge to deployed**: Shown with the number of tasks it is based on. — Rationale: Only tasks that record a deploy time can be measured, which may be few in some deployments.
- **Trend grouping**: Fixed to honour hourly and weekly requests. — Rationale: The page already asks for them; the one-day and ninety-day charts change shape as a result.
- **Tiles with no trend**: Not clickable. — Rationale: Chosen as the default over adding trend series for them, which is more work for little value. _(Can be revisited before plan-session.)_
- **Export shape**: One file per chart or group, holding rows. — Rationale: Decided by the owner; a whole-page export and summary exports were considered and rejected.
- **Export mechanics**: Written as rows are read, fresh reads, formula protection, titles included, no row cap, signed-in users only. — Rationale: No cap means a large export must not be held in memory; titles come from outside the deployment and must be treated as untrusted.
- **Readiness export**: One line per repo and failing check. — Rationale: The stored summary lists failing checks only.
- **Help standard**: Dashboard tooltips stay inline. — Rationale: The dashboard has no entry in the console help catalogue today; adding one is a separate piece of work.

## Success Criteria

- An operator opening the dashboard sees, without scrolling far: Shipwright PRs merged with
  the 7-day figure, tasks completed, tasks created by system crons, and Shipwright's share of
  merged PRs.
- Every number on the page has a label and tooltip that match its calculation, and every ratio
  shows what it is out of.
- No cost or token figure appears anywhere on the signed-in or public dashboard, and the
  routes that served them are gone.
- The public dashboard still shows its repo's results with corrected metrics and its own four
  headline numbers.
- An operator can see how often each system cron fired, how many tasks it created and what
  became of them, how long merged work takes to deploy, and what is waiting on a person.
- From each chart or group an operator can download the rows behind it, limited to the
  accounts they are allowed to see.
- The dashboard is ready for a second tab: adding one requires no change to how Operations is
  rendered.
- The page-load budgets hold, and `task ci` and the dashboard e2e suite pass.
