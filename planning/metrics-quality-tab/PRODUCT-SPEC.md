<!-- shipwright: session=metrics-quality-tab repos=app-vitals/shipwright spec=0001 -->
# Metrics Dashboard: Quality Tab — Product Specification

**Date**: 2026-12-13
**Session**: metrics-quality-tab
**Repos**: app-vitals/shipwright
**Status**: Draft

## Overview

Shipwright records, for every pull request an agent opens, whether it was right the first
time, what each reviewer found, and which plan and spec it came from. This spec adds a
**Quality** tab to the signed-in metrics dashboard that shows that data: the share of perfect
pull requests, where in the process quality is lost, how closely agents follow their
instructions, how each reviewer performs, and how planning choices affect results. Quality
metrics are always recorded; displaying them is off by default and turned on by a chart value.
It is for the people who tune the agents' commands and plans.

## Problem Statement

- The recording of quality data has shipped, but nothing displays it. The verdict on each pull
  request, the per-reviewer records and the stamps on plans can be read only by calling the
  task store directly.
- The existing quality figures (CI first pass, clean first review, simplify fixes, commits per
  PR) sit on the Operations tab, mixed with throughput, and are shown in every deployment
  whether or not the operator wants quality on display.
- The adherence report that says whether agents followed their required steps exists only as
  an admin API. It is slow on anything but a short window, is not scoped to an account, and is
  restricted to platform admins, so it cannot back a dashboard section.
- The tab structure added for Operations selects an active tab but renders the same content
  whichever tab is asked for, so a second tab cannot be added without finishing it.

## Users & Context

- **Command and plan authors**, who change the agents' instructions and need to see whether a
  change improved results, and where misses come from.
- **Operators** of a deployment, who decide whether quality metrics are shown at all.
- When the tab is enabled, everyone who can see an account's dashboard can see its Quality
  tab, with the same account scoping as Operations.
- **Visitors to the public read-only dashboard.** It shows quality figures for its one repo
  only when the same switch is on.

---

## Features

### Feature 1: The switch, and a real second tab

**Priority**: High
**Description**: A chart value turns the Quality tab on. Off is the default. When it is off,
nothing about quality is displayed or served; when it is on, the dashboard shows two tabs.

**User Stories**:
- As an operator, I want quality metrics hidden unless I enable them, so that I choose when
  they are on display.

**Requirements**:
- Chart value `metrics.qualityTab.enabled`, default `false`, passed to the metrics service as
  `SHIPWRIGHT_METRICS_QUALITY_TAB_ENABLED`.
- When off: the Quality tab is not offered, a request for it shows Operations, no tab bar is
  shown, and every Quality data and export route answers 404.
- When on: the tab bar shows Operations and Quality, and the Quality tab renders its own
  content.
- The page renders only the active tab's content. Operations content is not rendered on the
  Quality tab and is not requested by its script.
- The switch does not affect recording. All quality data is written whether it is on or off.
- The Quality routes are covered by the authentication and account-scoping checks that cover
  the existing routes, and are proven to reject unauthenticated callers.
- The public dashboard never shows a tab bar.

**Acceptance Criteria**:
- [ ] With the setting off, `/dashboard?tab=quality` returns 200, renders Operations content and no tab bar
- [ ] With the setting off, every Quality data route and every Quality export route returns 404
- [ ] With the setting on, `/dashboard` renders a tab bar with exactly two links, and `/dashboard?tab=quality` renders Quality content and none of the Operations sections
- [ ] With the setting on, loading the Quality tab makes no request to the Operations summary or trends routes
- [ ] The env getter treats `true` and `1` as on and anything else as off (unit test)
- [ ] Rendering the chart with `metrics.qualityTab.enabled=true` sets the env on the metrics container; the default render does not (chart test)
- [ ] The values schema accepts `metrics.qualityTab.enabled` and rejects a non-boolean
- [ ] The route authorisation sweep covers the Quality routes with the setting on
- [ ] The existing Operations page-load budget tests pass unchanged with the setting off

**Technical Considerations**: The tab list is hardcoded to one tab in the dashboard handler,
and the page function resolves an active tab without branching on it; both must change. The
client script loads the Operations summary and trends on start and on its refresh timer, so it
needs to know which tab it is on. The flag should reach the app through its dependencies, not
a direct environment read, so tests can set it. The chart's metrics values block rejects
unknown keys, so the schema must list the new one. The chart's version and changelog are not
edited by hand. The browser test server runs with the flag off; the flag-on cases need their
own server so the existing tab tests keep their meaning.

**Source Map**:
- `app-vitals/shipwright`: `metrics/src/lib/env.ts` — setting getter
- `app-vitals/shipwright`: `metrics/src/server.ts`, `metrics/src/api.ts` — pass the setting; build the tab list; register or guard Quality routes
- `app-vitals/shipwright`: `metrics/src/dashboard/dashboard-page.ts` — Quality tab; render by active tab
- `app-vitals/shipwright`: `metrics/src/dashboard/app.js` — tab-aware loading and refresh
- `app-vitals/shipwright`: `charts/shipwright/values.yaml`, `charts/shipwright/values.schema.json`, `charts/shipwright/templates/metrics-deployment.yaml` — value and env
- `app-vitals/shipwright`: `charts/shipwright/tests/metrics_workload_test.yaml`, `charts/shipwright/README.md` — chart test and value row
- `app-vitals/shipwright`: `metrics/src/dashboard-tabs.smoke.test.ts`, `metrics/src/route-auth-sweep.smoke.test.ts`, `metrics/e2e/test-server.ts` — tests
- `app-vitals/shipwright`: `docs/metrics.md`, `docs/configuration.md` — setting documented

**Testing Strategy**: Layer: smoke — the on and off behaviour of the page and routes are HTTP contracts. Unit for the getter and tab markup. Chart tests for the value. E2E for tab navigation.

---

### Feature 2: Quality figures leave Operations

**Priority**: High
**Description**: Pipeline Quality, the feature table and the trends chart move from Operations
to the Quality tab. A deployment with the switch off displays no quality figure anywhere.

**User Stories**:
- As an operator with the switch off, I want Operations to show throughput and repo health
  only.

**Requirements**:
- Operations no longer renders Pipeline Quality, the feature table or the trends chart, in any
  deployment.
- With the switch on, those three sections appear on the Quality tab.
- On the Quality tab, Pipeline Quality keeps only detail that the perfect-PR section does not
  already state: CI fix attempts, simplify fixes and commits per PR. It shows no separate
  clean-first-review or CI-first-pass rate.
- The public dashboard shows quality figures only when the switch is on. With it off, its
  headline row has tasks completed and Shipwright PRs merged only, and it shows no Pipeline
  Quality, feature table or trends. With it on, it shows its four-tile headline and those
  sections for its repo, using the same definitions as the Quality tab.

**Acceptance Criteria**:
- [ ] The rendered Operations tab contains no Pipeline Quality, feature table or trends section, with the setting on or off
- [ ] With the setting on, the rendered Quality tab contains all three sections
- [ ] The Quality tab's Pipeline Quality section contains no clean-first-review rate and no CI-first-pass rate
- [ ] With the setting off, the rendered public dashboard's headline row has exactly two tiles and the page contains none of the three sections
- [ ] With the setting on, the rendered public dashboard's headline row has four tiles and the page contains the three sections
- [ ] The Operations page-load budget tests pass, with their expected request counts updated for the removed sections

**Technical Considerations**: The public dashboard is rendered by the same page function and
served by a separate app factory, which must also receive the setting. The public surface
stays narrowed to its one repo. A panel showing clean first review on Operations was added
shortly before this spec; it moves with its section and is then dropped in favour of the
perfect-PR parts.

**Source Map**:
- `app-vitals/shipwright`: `metrics/src/dashboard/dashboard-page.ts` — sections by tab and by setting, public headline
- `app-vitals/shipwright`: `metrics/src/dashboard/app.js` — section registry by tab
- `app-vitals/shipwright`: `metrics/src/api.ts` — setting passed to the public app
- `app-vitals/shipwright`: `metrics/src/dashboard/__snapshots__/dashboard-page.unit.test.ts.snap` — updated
- `app-vitals/shipwright`: `metrics/src/api.public.smoke.test.ts`, `metrics/e2e/dashboard.e2e.ts`, `metrics/e2e/page-load-budget.e2e.ts` — tests
- `app-vitals/shipwright`: `docs/metrics.md` — which sections appear where

**Testing Strategy**: Layer: unit — which sections render for a tab and a setting is a pure render. Smoke for the public surface. E2E for budgets.

---

### Feature 3: The perfect pull request

**Priority**: High
**Description**: The Quality tab opens with the share of Shipwright pull requests that were
perfect, the three parts that make up the verdict, and how the rate has moved week by week.

**User Stories**:
- As a command author, I want to see the perfect-PR rate and which part is missed most, so
  that I know where to work.
- As a command author, I want to see when a new plugin version reached the agents, so that I
  can read a change in the rate against it.

**Requirements**:
- The figures come from the verdict stored on each Shipwright-origin pull request.
- **Headline**: perfect PRs out of PRs with a final verdict of perfect or missed, in the
  selected range. Shown with both counts.
- **Three parts**, each as pass out of known (pass plus miss), with the number unknown stated:
  no commits after the PR opened; CI passed first time; clean first review.
- Also shown: how many PRs have a blank verdict, and how many were closed without merging.
- A merged PR is placed in the range by its merge time; a PR closed without merging by the
  time its verdict was evaluated.
- **Secondary figure**: the stricter outcome that also requires no defect for 30 days after
  merge, shown as known-perfect out of known, with a note that recent PRs are not yet known.
- **Weekly trend** of the perfect-PR rate.
- **Release markers** on the trend: the date each plugin version was first seen on an agent
  run. If that cannot be supplied without a change outside this repository, the trend ships
  without markers and the markers are added when it can.
- These are the only review and CI rates on the tab.

**Acceptance Criteria**:
- [ ] The perfect-PR route returns, for a range and account, counts of perfect, missed, blank and closed-without-merge PRs, and pass, miss and unknown counts for each of the three parts (integration test over recorded data)
- [ ] A PR with a blank verdict is in neither the headline numerator nor its denominator
- [ ] A part's rate is pass divided by pass plus miss; unknown is reported separately and never counted as either
- [ ] A PR closed without merging appears in the week of its verdict's evaluation time, and a merged PR in the week of its merge
- [ ] A PR whose origin is not Shipwright is excluded
- [ ] The headline and each part render their numerator and denominator in the page
- [ ] The weekly trend returns one bucket per week in the range, each with perfect and final-verdict counts
- [ ] When release markers are available, a version first seen inside the range is returned with its date; when they are not, the trend renders with no markers and no error
- [ ] The read that feeds this section does not add fields to the reads used by the Operations tab (the Operations request-count test passes unchanged)

**Technical Considerations**: The verdict columns are stored and can be requested through the
PR list's field projection; the stricter outcome is derived on read and is not projectable
today, so it needs either a projection change or the same rule applied from projectable
fields. No server-side aggregate exists; the provider aggregates from a windowed PR read that
should use its own field list so Operations reads do not grow. The committed generated
task-store types predate the verdict fields and must be regenerated before the client can
name them. A blank verdict is provisional and can later become perfect or missed, so the most
recent week can change. The CI part reflects the CI fix attempts recorded by the dev-task run
across a PR's linked tasks. The existing PR outcomes route groups by instruction fingerprint
over overlapping time windows and carries no verdict, so it does not serve this section. The
plugin carries no version in the repository; the version is stamped at image build and is
recorded on each agent run, but the admin statistics the dashboard reads do not expose it.

**Source Map**:
- `app-vitals/shipwright`: `metrics/src/lib/task-store-client.ts` — quality PR field list and read
- `app-vitals/shipwright`: `admin/src/coding/task-store-types.ts` — regenerated
- `app-vitals/shipwright`: `metrics/src/providers/task-store-provider.ts`, `metrics/src/metrics-provider.ts`, `metrics/src/providers/task-store-recorded.ts` — aggregation and its double
- `app-vitals/shipwright`: `metrics/src/api.ts`, `metrics/src/schemas.ts` — route and schema
- `app-vitals/shipwright`: `metrics/src/dashboard/dashboard-page.ts`, `metrics/src/dashboard/app.js`, `metrics/src/dashboard/styles.css` — section and trend chart
- `app-vitals/shipwright`: `task-store/src/routes/prs.ts`, `task-store/src/outcome-fields.ts` — stricter outcome made readable in a list, if chosen
- `app-vitals/shipwright`: `admin/src/coding/agents-api-coding.ts`, `metrics/src/lib/admin-metrics-client.ts` — plugin version first seen
- `app-vitals/shipwright`: `metrics/src/fixtures/` — recorded data with verdicts

**Testing Strategy**: Layer: integration — the aggregation runs over recorded task-store data. Unit for rate and bucket helpers and markup. Smoke for the route.

---

### Feature 4: Stage by stage

**Priority**: Medium
**Description**: One card for each stage of the process — PRD, plan session, dev task, review,
patch, ship — with two or three numbers that show how that stage is doing.

**User Stories**:
- As a command author, I want to see each stage's numbers side by side, so that I can tell
  which stage to look at.

**Requirements**:
- Numbers available from existing lists, shown from the first release of the tab:

  | Stage | Numbers |
  |---|---|
  | PRD | Specs registered in range; share of planned tasks linked to a spec |
  | Plan session | Tasks planned; share cancelled or blocked |
  | Dev task | Share with zero CI fix attempts; average fix attempts |
  | Review | Clean first review (the verdict part); time from ready-for-review to reviewed |
  | Patch | Patch rounds per PR; PRs blocked after repeated identical CI failures |
  | Ship | Time from ready-to-merge to merged; time from merged to deployed |

- Three further numbers each need a new summary from the task store, and each is added
  independently when its summary exists: tasks whose description or model was edited after
  planning (plan session); local verification checks run and passed (dev task); findings per
  review (review).
- A number whose source is not yet available shows as not available, and never as zero.
- Findings rejected at patch are not shown.
- Each card states what its numbers count, with numerator and denominator for every ratio.

**Acceptance Criteria**:
- [ ] The stage route returns the numbers in the table above for a range and account (integration test over recorded data)
- [ ] The page renders six cards, each with a tooltip per number stating what is counted
- [ ] A number whose summary route is missing or fails renders as not available while the other numbers on the card render normally
- [ ] The task store returns, for an account and range, the count of tasks whose description or model changed after creation, in one request (integration test against a real database)
- [ ] The task store returns, for an account and range, verification checks counted by check name and status, in one request
- [ ] Neither new summary is exposed through the MCP server
- [ ] Loading the stage section issues no per-task and no per-PR request (asserted against the recorded client)

**Technical Considerations**: Task history is readable one task at a time and verification
checks one task or PR at a time, so both need an aggregate; reading them record by record
would cost thousands of requests. Findings per review comes from the summary Feature 6 adds.
The reviewed time on a PR is overwritten on each review cycle, so time to review is exact only
for PRs reviewed once; the card should say so. Whether the stored block reason identifies a
repeated-CI-failure block was not verified; the consecutive-failure counter is the fallback.
The windowed task read lacks the plan, spec, cancelled and blocked fields and needs its own
field list.

**Source Map**:
- `app-vitals/shipwright`: `metrics/src/lib/task-store-client.ts` — field lists and new summary reads
- `app-vitals/shipwright`: `metrics/src/providers/task-store-provider.ts`, `metrics/src/providers/task-store-recorded.ts` — stage numbers and double
- `app-vitals/shipwright`: `metrics/src/api.ts`, `metrics/src/schemas.ts` — route
- `app-vitals/shipwright`: `metrics/src/dashboard/dashboard-page.ts`, `metrics/src/dashboard/app.js`, `metrics/src/dashboard/styles.css` — cards
- `app-vitals/shipwright`: `task-store/src/routes/tasks.ts`, `task-store/src/routes/verification-checks.ts` — two summaries
- `app-vitals/shipwright`: `task-store/src/openapi-schemas.ts`, `task-store/openapi.json`, `mcp-server/src/tool-allowlist.ts` — schema; kept off the MCP surface
- `app-vitals/shipwright`: `docs/task-store.md`, `docs/metrics.md` — documented

**Testing Strategy**: Layer: integration — stage numbers over recorded data, and task-store summaries against a real database. Smoke for route contracts. Unit for card markup.

---

### Feature 5: Adherence

**Priority**: High
**Description**: For each command with a table of required steps, show how often runs followed
every step and, step by step, how often each was followed, skipped or could not be measured.

**User Stories**:
- As a command author, I want to see which required steps agents skip most, so that I can fix
  the instruction.

**Requirements**:
- The admin service offers a summarised adherence report: for an account, a command and a
  range, it returns the number of runs judged, the number that followed every measured
  required step, and for each step its title, how it is proven, and counts of followed,
  skipped and unmeasured. It returns no per-run rows.
- The summary is scoped to an account, and the caller's account is enforced. A platform admin
  may ask for any account or all.
- The summary answers within the dashboard's time budget for a 30-day range. It must not make
  a task-store request per run.
- The metrics service can call it with its existing service key.
- The Quality tab shows a rate per command (dev task, review, patch) and a step table per
  command.
- A skipped count links to the list of runs behind it where such a list exists.
- The section shows its own "not available" state when the summary is missing or fails, and
  the rest of the tab is unaffected.
- No reason for a skip is shown; that is not recorded yet, and the table must look complete
  without it.
- The existing detailed report and its route are unchanged.

**Acceptance Criteria**:
- [ ] The summary route returns, per command, runs judged, fully adherent runs, and per step: title, proof kind, followed, skipped and unmeasured counts
- [ ] The summary for one account contains no run belonging to another account (integration test with two accounts)
- [ ] A request for an account the caller may not see is refused
- [ ] Computing the summary over a window issues a bounded number of task-store requests that does not grow with the number of runs (asserted with a counting double)
- [ ] The metrics service key is accepted by the summary route
- [ ] The Quality tab renders one rate and one step table for each of dev task, review and patch
- [ ] When the summary route returns an error, the adherence section shows a not-available state and every other Quality section still renders
- [ ] The existing detailed adherence route returns the same response as before for the same recorded data

**Technical Considerations**: The existing report loads every run in the window and enriches
each with several task-store calls, four at a time, with no cap and no cache; it has no account
parameter and is restricted to platform admins. The summary needs the account filter on the
run query and on the enrichment, and a way to get the task-store facts it needs in bulk rather
than per run. The metrics service key is a platform-read key, which the current handler does
not accept. Proof kinds and step titles come from the required-steps tables, which exist for
dev task, review and patch. A dispatch proves that a step started, not that it was done well.

**Source Map**:
- `app-vitals/shipwright`: `admin/src/coding/dev-task-adherence.ts` — account filter, summary mode, bulk enrichment
- `app-vitals/shipwright`: `admin/src/coding/agents-api-coding.ts` — summary route and its authorisation
- `app-vitals/shipwright`: `admin/src/coding/task-store-fetchers.ts` — bulk reads
- `app-vitals/shipwright`: `admin/src/coding/openapi.coding.json`, `admin/src/coding/admin-types.ts` — regenerated
- `app-vitals/shipwright`: `metrics/src/lib/admin-metrics-client.ts` — summary call
- `app-vitals/shipwright`: `metrics/src/providers/task-store-provider.ts`, `metrics/src/api.ts`, `metrics/src/schemas.ts` — passthrough route
- `app-vitals/shipwright`: `metrics/src/dashboard/dashboard-page.ts`, `metrics/src/dashboard/app.js` — section
- `app-vitals/shipwright`: `plugins/shipwright/references/required-steps/` — step titles and proof kinds (read only)
- `app-vitals/shipwright`: `docs/metrics.md`, `docs/platform/agent-api-ops.md` — documented

**Testing Strategy**: Layer: integration — account scoping and request bounds need a real database and a counting double. Smoke for both routes. Unit for the table markup.

---

### Feature 6: Reviewers

**Priority**: Medium
**Description**: One row per reviewer subagent, showing how much it raises, how much of that
holds up, and what it alone catches.

**User Stories**:
- As a command author, I want to see which reviewers find things nobody else does and which
  are often wrong, so that I can decide which to keep and which to tune.

**Requirements**:
- The task store offers a summary of review passes for an account and range, grouped by
  reviewer type: review passes, findings returned, findings that survived verification,
  findings posted, findings only that reviewer raised, and findings another reviewer also
  raised.
- The Quality tab shows, per reviewer: findings per review pass; share upheld, defined as
  survived verification out of returned; caught alone; also raised by another.
- "Ran when configured" is shown per reviewer once the adherence summary supplies it, and as
  not available until then.
- A reviewer's findings rejected at the patch step are not shown.
- The same summary supplies findings per review for the review stage card.

**Acceptance Criteria**:
- [ ] The summary route returns the six counts per reviewer type for an account and range, in one request (integration test against a real database)
- [ ] A finding raised by two reviewers counts as "also raised by another" for both and "caught alone" for neither
- [ ] A reviewer that returned no findings on any pass appears with zeros, not absent
- [ ] Share upheld renders with its numerator and denominator, and as not available when a reviewer returned no findings
- [ ] The summary is not exposed through the MCP server
- [ ] The page renders one row per reviewer type present in the range

**Technical Considerations**: Reviewer outcomes and findings are stored per review pass and
carry the account and repo, but can be read only one PR at a time today. A re-sent pass
replaces its rows, and a review at a new commit is a new pass, so the unit is the pass. The
configured reviewer list is not stored with the pass; only the adherence report works it out.
There is no stable link between a review finding and a patch-step rejection.

**Source Map**:
- `app-vitals/shipwright`: `task-store/src/routes/prs.ts`, `task-store/src/pull-request-service.ts` — review-pass summary
- `app-vitals/shipwright`: `task-store/src/openapi-schemas.ts`, `task-store/openapi.json`, `mcp-server/src/tool-allowlist.ts` — schema; kept off the MCP surface
- `app-vitals/shipwright`: `metrics/src/lib/task-store-client.ts`, `metrics/src/providers/task-store-provider.ts`, `metrics/src/providers/task-store-recorded.ts` — read and double
- `app-vitals/shipwright`: `metrics/src/api.ts`, `metrics/src/schemas.ts` — route
- `app-vitals/shipwright`: `metrics/src/dashboard/dashboard-page.ts`, `metrics/src/dashboard/app.js` — table
- `app-vitals/shipwright`: `docs/task-store-pr-tracking.md`, `docs/metrics.md` — documented

**Testing Strategy**: Layer: integration — the grouping runs against a real database. Smoke for the route contracts. Unit for the table markup.

---

### Feature 7: Back to the plan

**Priority**: Medium
**Description**: Show how planning choices relate to outcomes, and which plans produce tasks
that miss most.

**User Stories**:
- As a plan author, I want to see how tasks fare by the complexity and model the plan gave
  them, so that I can plan differently.
- As a command author, I want to see which plans' tasks miss most and what produced each
  plan, so that I can compare versions of the planning instructions.

**Requirements**:
- **By planned complexity** and **by planned model**: tasks, and for each of the three verdict
  parts and the overall verdict, pass out of known.
- **Plans whose tasks miss most**: only plans with ten or more tasks in range. Per plan: its
  session, what produced it (plugin version, model, and who ran it), number of tasks, share
  perfect, and share edited after planning once that summary exists.
- The unit is the task. A task takes the verdict of its pull request. A task with no pull
  request, or whose pull request has a blank verdict, is counted in the task total and in no
  rate.
- A plan with no stamp is shown as unstamped.

**Acceptance Criteria**:
- [ ] The route returns outcome counts grouped by planned complexity and by planned model for a range and account (integration test over recorded data)
- [ ] Two tasks that share one pull request each take that pull request's verdict
- [ ] A task with no pull request appears in the task count and in no rate
- [ ] A plan with nine tasks in range is not listed; a plan with ten is
- [ ] A plan document with no stamp is listed as unstamped
- [ ] Every rate renders with its numerator and denominator

**Technical Considerations**: The plan stamp, the plan link on each task and the planned
complexity and model are all readable today; the windowed task read needs the plan and spec
ids added through its own field list. The document list is unpaged and has no date filter.
Tasks join to pull requests by repo and number within the account, and several tasks can share
one. Stamps are absent on plans registered before stamping shipped and on runs from a
development checkout.

**Source Map**:
- `app-vitals/shipwright`: `metrics/src/lib/task-store-client.ts` — documents read, task field list
- `app-vitals/shipwright`: `metrics/src/providers/task-store-provider.ts`, `metrics/src/providers/task-store-recorded.ts` — grouping and double
- `app-vitals/shipwright`: `metrics/src/api.ts`, `metrics/src/schemas.ts` — route
- `app-vitals/shipwright`: `metrics/src/dashboard/dashboard-page.ts`, `metrics/src/dashboard/app.js` — tables
- `app-vitals/shipwright`: `docs/metrics.md` — documented

**Testing Strategy**: Layer: integration — the joins and counting rules run over recorded data. Unit for grouping helpers. Smoke for the route.

---

### Feature 8: CSV exports for the Quality tab

**Priority**: Low
**Description**: Each Quality section has an export of the rows behind it, built on the export
mechanism the Operations tab already has.

**User Stories**:
- As a command author, I want the per-PR verdicts in a spreadsheet, so that I can slice them
  my own way.

**Requirements**:
- Four exports:

  | Section | One line per | Columns include |
  |---|---|---|
  | Perfect PR | Shipwright pull request | repo, number, title, opened and merged times, commits at open and at merge, CI fix attempts, review and patch rounds, each verdict part, outcome, parts missed, linked tasks |
  | Adherence | Command and required step | command, step, proof kind, followed, skipped, unmeasured |
  | Reviewers | Finding | repo, PR number, pass, reviewers, verification state, posted, file, line, title |
  | Back to the plan | Task | id, title, session, plan, spec, planned model and complexity, PR number, outcome |

- The same rules as the existing exports: signed-in users only, account scope from the picker
  with an account column for an all-accounts export, fresh reads, rows written as they are
  read, formula-neutralised text, no row cap, file name stating group, account and range.
- The Quality exports exist only when the switch is on.

**Acceptance Criteria**:
- [ ] With the setting on, each of the four export routes returns `text/csv` with the documented header row for a signed-in user
- [ ] With the setting off, each of the four returns 404
- [ ] A bearer-only request is refused, and an account member cannot export another account
- [ ] The perfect-PR export reads pull requests a page at a time and contains every row exactly once across more than one page (integration test)
- [ ] The Quality tab renders an export button in each of the four sections

**Technical Considerations**: The existing export routes register every group in one list, so
Quality groups need their own list tied to the switch. The existing page-at-a-time reader is
for tasks only; the merged-PRs export holds its list in memory, so a pull-request reader is new
work. The adherence export is by command and step because the summary carries no per-run rows.
The finding export needs a paged read of review findings by account and range.

**Source Map**:
- `app-vitals/shipwright`: `metrics/src/export-routes.ts`, `metrics/src/metrics-provider.ts` — Quality export groups
- `app-vitals/shipwright`: `metrics/src/lib/task-store-client.ts` — pull-request page reader; findings read
- `app-vitals/shipwright`: `metrics/src/providers/task-store-provider.ts`, `metrics/src/providers/task-store-recorded.ts` — export rows and double
- `app-vitals/shipwright`: `task-store/src/routes/prs.ts` — paged findings list
- `app-vitals/shipwright`: `metrics/src/dashboard/dashboard-page.ts`, `metrics/src/dashboard/app.js` — buttons
- `app-vitals/shipwright`: `metrics/src/api.export.smoke.test.ts`, `metrics/src/route-auth-sweep.smoke.test.ts` — tests

**Testing Strategy**: Layer: smoke — headers, authorisation and the switch are route contracts. Integration for paging.

---

## Technical Constraints

- **Nothing in this spec blocks other work.** Every task is completable in this repository by
  an agent, with no step that needs a person and no dependency on a release from another
  repository. Where a source might need such a release, the feature ships without that part.
- **Every Quality section loads and fails on its own.** A slow, missing or failing source shows
  that section as not available and never blanks the tab.
- **Not available is not zero.** A number with no source, or with nothing to divide by, shows
  no value.
- **Recording is untouched.** This spec changes what is displayed and served, not what is
  written.
- **One definition per figure.** The verdict parts are the only review and CI rates shown.
- The Operations tab's page-load budgets and request counts must hold; the Quality tab gets
  its own budget case. Only one request may be needed for what is visible before scrolling.
- Account scoping applies to every Quality read and export, in the metrics service, the task
  store and the admin service.
- No cost or token figure appears anywhere.
- No hard-coded colours outside the palette; every chart and bar is readable without colour.
- New task-store and admin routes are documented, added to their generated API descriptions,
  and kept off the MCP surface.
- The chart's version and changelog are not edited by hand.
- This repository is public: fixtures and test data use made-up names.
- Test isolation rules apply: injected clock, recorded clients, no module mocks and no global
  overrides.

## Scope

**In Scope**:
- The chart value, the setting, and server-side enforcement of the Quality tab.
- Rendering by active tab, and tab-aware loading in the client script.
- Moving Pipeline Quality, the feature table and trends to the Quality tab.
- The public dashboard showing quality figures only when the switch is on.
- The perfect-PR section, stage cards, adherence, reviewers and back-to-the-plan sections.
- A summarised, account-scoped adherence report in the admin service.
- Task-store summaries for edited-after-planning, verification checks and review passes.
- Plugin version first-seen dates, where obtainable within this repository.
- Four CSV exports.

**Out of Scope**:
- Why a pull request missed: failure types, finding categories, and a ranked list of causes.
- A weekly review, or any proposal of changes to instructions.
- Reasons for skipped steps, and proof that a test was written first.
- Findings rejected at the patch step, per reviewer or per stage.
- Required-steps tables for commands that do not have one.
- Restricting the Quality tab to particular roles.
- Enabling the switch in any particular deployment.
- Any change to what is recorded.
- Cost and token figures.

## Priorities & Sequence

Feature 1 comes first; every other feature renders inside the tab it creates. Feature 2
follows directly, so the tab has content and Operations is settled. Feature 3 is next and is
the reason the tab exists. Features 4 to 7 are independent of each other once Feature 1 is in
place, and within them each new summary (edited after planning, verification checks, review
passes, adherence) is its own piece of work that a section picks up when it exists; no section
waits for a summary to ship its other numbers. Feature 8 follows the sections whose rows it
exports. An operator upgrading a deployment that has the public dashboard on must enable the
switch to keep quality figures on that page.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| The switch and second tab | smoke | On and off behaviour of the page and routes are HTTP contracts; chart tests cover the value |
| Quality figures leave Operations | unit | Which sections render for a tab and a setting is a pure render |
| The perfect pull request | integration | Aggregation over recorded task-store data |
| Stage by stage | integration | Stage numbers over recorded data; task-store summaries against a real database |
| Adherence | integration | Account scoping and request bounds need a real database and a counting double |
| Reviewers | integration | Grouping against a real database |
| Back to the plan | integration | Joins and counting rules over recorded data |
| CSV exports | smoke | Headers, authorisation and the switch are route contracts |

## Resolved Decisions

- **Where quality figures are displayed**: Only on the Quality tab, and only when the switch is on; Pipeline Quality, the feature table and trends leave Operations for every deployment. — Rationale: Quality metrics are always recorded and displayed only by choice.
- **The public dashboard**: Shows quality figures only when the same switch is on. — Rationale: One switch governs every display of quality; public mode alone is not consent to show it.
- **Who sees the tab**: Everyone who can see the account's dashboard. — Rationale: Matches Operations and needs no separate role check.
- **Adherence source**: A new summarised, account-scoped report in the admin service, built here. — Rationale: The existing report is slow on long windows, unscoped and admin-only, so it cannot serve account viewers.
- **Headline definition**: The stored verdict; the stricter 30-day outcome is a secondary figure. — Rationale: The stricter outcome is unknown for every pull request merged in the last 30 days.
- **One version of each figure**: The verdict parts are the only review and CI rates on the tab; the older per-task and merged-only figures are not shown. — Rationale: Two near-identical numbers on one page invite the confusion the dashboard cleanup removed. Accepted cost: the figures shift on release, and their history starts when recording began.
- **Dating a pull request closed without merging**: By when its verdict was evaluated. — Rationale: It has no merge time and no stored close time.
- **Release markers**: Plugin version first seen on an agent run, supplied by the admin service; if that needs a change outside this repository the trend ships without markers. — Rationale: It is the accurate source, and it must not block the tab.
- **Stage numbers needing new summaries**: Three are added as independent work; cards ship first with what is available. — Rationale: Reading them record by record would cost thousands of requests, and nothing should wait on them.
- **Findings rejected at patch**: Not shown. — Rationale: There is no stable link between a review finding and its rejection.
- **Upheld**: Survived verification out of returned. — Rationale: The patch-rejection half of the original definition has no source yet.
- **Ran when configured**: Taken from the adherence summary when it exists. — Rationale: The configured reviewer list is not stored with a review pass.
- **Unit for back to the plan**: The task, taking its pull request's verdict; tasks without a final verdict are counted in totals and in no rate. — Rationale: Plans are made of tasks; this keeps shared pull requests and blank verdicts from distorting rates.
- **Adherence export**: One line per command and step. — Rationale: The summary carries no per-run rows, and per-run detail stays in the existing admin report. _(Can be revisited before plan-session.)_
- **Non-blocking rule**: No task waits on a person or on another repository; sections degrade independently. — Rationale: Set by the owner for this spec.
- **Enabling the tab for a deployment**: Not part of this spec. — Rationale: It is a per-deployment choice made in that deployment's configuration.

## Success Criteria

- With the switch off, a deployment's signed-in and public dashboards display no quality
  figure, no Quality route answers, and recording continues as before.
- With the switch on, a viewer can open the Quality tab and see the perfect-PR rate with its
  three parts, each showing what it is out of, and how the rate moved week by week.
- The same viewer can see each stage's numbers, how often each required step was followed for
  each command, how each reviewer performs, and how outcomes vary by planned complexity,
  model and plan.
- Every figure is limited to the accounts the viewer may see, including adherence.
- Any one section can be unavailable without affecting the others.
- No task in the plan for this spec needs a person or waits on another repository.
- The Operations budgets hold, the Quality tab meets its own, and `task ci`, the chart checks
  and the dashboard browser tests pass.
