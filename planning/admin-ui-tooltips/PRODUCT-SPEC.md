<!-- shipwright: session=admin-ui-tooltips repos=app-vitals/shipwright,app-vitals/agent spec=0001 -->
# Admin UI Tooltip Standard — Product Specification

**Date**: 2026-12-03
**Session**: admin-ui-tooltips
**Repos**: app-vitals/shipwright, app-vitals/agent
**Status**: Draft

## Overview

The system-crons settings page has a tooltip that works well: an ⓘ button, a short plain-English summary, and a "Learn more" link to the public docs, with the wording held in one catalogue and checked by a test. This spec makes that the single tooltip standard for the whole admin console and adds tooltips wherever a label is not self-explanatory. It is for operators and team members who use the admin console and should not need to read source or ask what a term means.

## Problem Statement

The admin console explains itself in three inconsistent ways. The ⓘ popover exists only on system crons. Two column headers use a hover-only CSS tip that cannot be reached by keyboard and has no link. About twenty labels and badges rely on browser `title` hover text. Roughly a hundred other labels — queue phases, HITL, review states, board columns, claim heartbeats, template vs custom values — have no explanation at all. A new user cannot tell what "Blocked-HITL", "posted", "Eligible agents" or "learned skip" mean without leaving the product.

## Users & Context

- **Operators / account admins** configuring agents, crons, tokens and GitHub access on the platform pages, and reading queue, task and PR state.
- **Team members** following sessions, clearing human-in-the-loop steps and reading task and PR status.
- **Visitors to the public task board**, who see the same task columns and badges without signing in.

All of them meet the jargon while doing something else; they need a one-glance answer in place and a link when they want depth.

---

## Features

### Feature 1: Shared info tooltip component

**Priority**: High
**Description**: One reusable tooltip renderer and its styles in the platform admin package, so platform pages and Shipwright pages use the same implementation.

**User Stories**:
- As an admin console user, I want every tooltip to look and behave the same so that I learn it once.
- As a keyboard or screen-reader user, I want to reach and read a tooltip without a mouse.

**Requirements**:
- A renderer that takes an id, the label being explained, a summary and a docs link, and returns: a focusable `<button type="button">` showing ⓘ with `aria-label="About {label}"` and `aria-describedby`, plus a `role="tooltip"` popover holding the escaped summary and a "Learn more →" link (`target="_blank" rel="noopener"`).
- The popover opens on hover and on keyboard focus, with no JavaScript.
- The styles ship in the admin base stylesheet so every page has them without a per-page style block; colours come from the existing theme variables and work in light and dark themes.
- Activating the button must not trigger its container (collapsible card, sortable header, clickable row).
- An alignment option so a tooltip near the right edge opens leftward and is not cut off.
- One exported constant for the docs base address (`https://shipwrightharness.com/docs/`), fixed in code.
- The old hover-only header-tooltip styles stay in the package (exports are additive-only).

**Acceptance Criteria**:
- [ ] Unit test: rendered markup contains a `button` whose `aria-describedby` equals the popover's `id`, and the popover has `role="tooltip"`.
- [ ] Unit test: summary, label and link are HTML-escaped (a summary containing `<`, `"` and `'` renders escaped).
- [ ] Unit test: the link has the given `href`, `target="_blank"` and `rel="noopener"`, and the text "Learn more".
- [ ] Unit test: the base stylesheet contains the tooltip rules, including the hover and focus-within rule that reveals the popover.
- [ ] The renderer is importable from the published admin package by a consumer repo, and the consumer-compatibility check passes.
- [ ] In a browser, in light and dark themes, a tooltip opens on hover and on Tab focus, and the link is clickable while the popover is open.

**Technical Considerations**: Model on the existing private `renderCronInfo` and `CRON_INFO_STYLE`. Add the styles to `baseStyles()`; the package's wildcard export already makes any source module importable. A `feat` title releases a minor version, and the automated platform-release PR bumps the pin in Shipwright.

**Source Map**:
- `app-vitals/agent`: `admin/src/admin-ui-styles.ts` — add tooltip rules to `baseStyles()`
- `app-vitals/agent`: `admin/src/admin-ui-styles.unit.test.ts` — assert the new rules
- `app-vitals/agent`: `admin/src/admin-ui-info-tip.ts` — new module (renderer + docs base constant)
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-system-crons.ts` — reference implementation to generalise

**Testing Strategy**: Layer: unit — pure string rendering, no I/O.

---

### Feature 2: Admin console glossary page, help catalogue and drift guard

**Priority**: High
**Description**: The place every "Learn more" link lands, the single source of tooltip wording for Shipwright-owned pages, and the test that keeps the two in step.

**User Stories**:
- As a user, I want "Learn more" to take me to the exact term with a fuller explanation.
- As a contributor, I want a failing test when I add a tooltip without a docs section, or change one wording without the other.

**Requirements**:
- A new public docs page, "Admin console glossary", grouped by area (Queue & activity, Tasks, Sessions, PRs, Verification, System crons settings, Notifications, Agents, Settings). Each term is a heading with a fixed, explicit anchor id. The first paragraph under it is the tooltip summary; further explanation and links to deeper pages follow.
- The page is registered in the docs source map and linked from the admin console docs page.
- A typed help catalogue in Shipwright's admin code: one entry per help id with a summary and an anchor equal to the id (kebab-case), plus a helper that renders the shared tooltip for an id.
- Summaries are 1–3 sentences of plain English, at most 280 characters.
- A drift guard at the repo root: every catalogue entry has a glossary section; the section's first paragraph equals the summary word for word; no section in a Shipwright-owned group lacks a catalogue entry.
- System-cron tooltips keep their own catalogue and docs page; the existing guard for them keeps passing.
- A short "Tooltips" section in the agent web UI docs: the standard, how to add one, what the guard checks.

**Acceptance Criteria**:
- [ ] The glossary page builds and is reachable at `/docs/admin-console-glossary/`; a browser test opens it and resolves one term anchor.
- [ ] The docs source-map test passes with the new page listed.
- [ ] Drift-guard test fails, with a message naming the id, when (a) a catalogue entry has no section, (b) a section's first paragraph differs from the summary, (c) a Shipwright-group section has no catalogue entry — each proven by a fixture case.
- [ ] Unit test: every catalogue summary is non-empty, at most 280 characters, and its anchor equals its id.
- [ ] Unit test: looking up an unknown id or a prototype key (e.g. `constructor`) returns nothing and renders nothing.
- [ ] The existing system-crons drift guard still passes unchanged in behaviour.

**Technical Considerations**: Generalise `parseSections` / `checkSystemCronDocs` from the existing system-crons guard into a reusable checker; the guard must live under root `scripts/` because the root test run does not import from `site/`. Use raw `<h3 id="…">` headings so anchors do not depend on the slugger. `site/` is outside the Bun workspace — admin code must not import from it; the guard reads the page as text.

**Source Map**:
- `app-vitals/shipwright`: `site/src/content/docs/admin-console-glossary.mdx` — new page
- `app-vitals/shipwright`: `site/docs-source-map.json` — register the page
- `app-vitals/shipwright`: `site/src/content/docs/admin-console.mdx` — link to the glossary
- `app-vitals/shipwright`: `admin/src/coding/help-catalogue.ts` — new catalogue + render helper
- `app-vitals/shipwright`: `admin/src/coding/system-cron-docs.ts` — unchanged catalogue, pattern to follow
- `app-vitals/shipwright`: `scripts/system-crons-docs.unit.test.ts` — extract the reusable checker
- `app-vitals/shipwright`: `scripts/help-catalogue-docs.unit.test.ts` — new guard
- `app-vitals/shipwright`: `docs/agent-web-ui.md` — "Tooltips" section

**Testing Strategy**: Layer: unit — catalogue shape and text comparison against a file read; plus one e2e (Playwright) spec for the page in `site/`.

---

### Feature 3: Move existing Shipwright tooltips to the standard

**Priority**: High
**Description**: Every explanatory tooltip that exists today on Shipwright-owned pages uses the shared component, and the old mechanism cannot come back.

**Requirements**:
- The system-cron tooltip renders through the shared component; its page-local style block is removed. Wording and link targets do not change.
- "Review Cycles" and "Patch Cycles" column headers on the PRs list use the shared component with catalogue entries, replacing the hover-only tip.
- The sessions-list pager note ("Only sessions you have access to are listed…") becomes a standard tooltip.
- Hover titles that only reveal a full value (timestamp, full id, a dynamic skip / blocked / error reason) are unchanged. Titles that name an icon-only control ("View PR") are unchanged.

**Acceptance Criteria**:
- [ ] Smoke test: each system-cron card renders the shared tooltip with the same summary and the same `…/docs/system-crons/#{id}` link as before; a cron with no catalogue entry renders no tooltip.
- [ ] Unit test: the PRs list "Review Cycles" and "Patch Cycles" headers each contain a `role="tooltip"` popover and a glossary link.
- [ ] Content test: no non-test file under the Shipwright admin coding directory contains `header-tooltip` or `data-tip`.
- [ ] No page under the coding directory emits a tooltip `<style>` block of its own.
- [ ] Clicking the ⓘ on a cron card does not expand or collapse the card (browser check).

**Technical Considerations**: Existing tests pin the old markup and must be updated in the same change (`data-cron-info`, single style tag, `header-tooltip` regex). Requires the platform release containing Feature 1 to be pinned in Shipwright.

**Source Map**:
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-system-crons.ts` — delegate to shared component, drop local styles
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-system-crons.smoke.test.ts` — update assertions
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-work-item-pages.ts` — cycle headers
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-work-item-pages.unit.test.ts` — update assertions
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-sessions-list.ts` — pager note

**Testing Strategy**: Layer: smoke — rendered pages via in-process requests; unit for individual renderers; content test for the ban.

---

### Feature 4: Tooltips on Queue & Activity

**Priority**: Medium
**Description**: Explain the work queue and cron-run log on the per-agent and all-agents Queue & Activity pages.

**Requirements**: Standard tooltips, one per term per page, on: Upcoming, Past, Last computed; Upcoming columns Type, Phase (naming dev-task, plan, review, patch, merge), Age, Eligible agents, Queued by; cron-run columns Outcome (completed / skipped / failed / unknown, and that skipped is hidden by default), Duration (what `~` means), Last Heartbeat, Tokens, Model, Session; the Cron and Outcome filters.

**Acceptance Criteria**:
- [ ] Unit test: both Queue & Activity renderers output a standard tooltip for each help id listed for this feature, each exactly once per page.
- [ ] Every help id used has a catalogue entry and a glossary section (drift guard passes).
- [ ] Sorting, filtering and row links on the page behave as before with tooltips present (existing tests pass).

**Source Map**:
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-queue-pages.ts` — add tooltips to headers, section titles, filters
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-queue-pages.unit.test.ts`
- `app-vitals/shipwright`: `admin/src/coding/help-catalogue.ts`, `site/src/content/docs/admin-console-glossary.mdx` — new entries and sections

**Testing Strategy**: Layer: unit — pure renderers.

---

### Feature 5: Tooltips on Tasks list, board, task detail and the public board

**Priority**: Medium
**Description**: Explain task states, kinds and metadata wherever tasks are listed or shown.

**Requirements**: Standard tooltips on: state tabs (Ready / In Progress / Blocked / Closed); board columns (Planning, Queued, In Progress, Blocked-HITL, Ideas); filters HITL, Status (including the difference between merged, done, deployed and released), Kind, Source, Session; columns Assignee vs Owner, Source, Origin; Release and Promote actions; quick-add Kind and Account "Auto (by repo)"; task-detail rows Layer, Agent Hint, Claimed By, Complexity, Skip Count, Dependencies (the `@released` / `@deployed` gates), and the review card's Review State, Review Cycles and Patch Cycles. The public read-only board shows the same tooltips.

**Acceptance Criteria**:
- [ ] Unit test: table view, board view and task detail each output a standard tooltip for each help id listed for them, each once per page.
- [ ] Smoke test: the public task board response contains at least one standard tooltip, and every tooltip link on it points to the public docs domain.
- [ ] Drift guard passes for all new ids.

**Source Map**:
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-work-item-pages.ts` — tasks list, board, task detail renderers
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-work-item-pages.unit.test.ts`, `admin/src/coding/admin-ui-public-tasks.smoke.test.ts`
- `app-vitals/shipwright`: `admin/src/coding/help-catalogue.ts`, `site/src/content/docs/admin-console-glossary.mdx`

**Testing Strategy**: Layer: unit for renderers; smoke for the public route.

---

### Feature 6: Tooltips on Sessions and notification settings

**Priority**: Medium
**Requirements**: Standard tooltips on: sessions-list sections (Waiting on you / Active / Closed), Open/Total, Waiting since, Mine / All, Archived; session detail state badge (Waiting / Active / Closed / Empty), Follow, the "Needs you" panel and its Kind and Command columns, Est. Hours, Layers, Dependency graph, Archive and Assign to me, Documents Kind and PR status; notification settings: Push notifications, automatic follow, Reminder hour.

**Acceptance Criteria**:
- [ ] Unit test: sessions list, session detail and the notifications settings page each output a standard tooltip for each help id listed for them, once per page.
- [ ] Existing inline help paragraphs on the notifications page are still present.
- [ ] Drift guard passes for all new ids.

**Source Map**:
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-sessions-list.ts`, `admin/src/coding/admin-ui-sessions.ts`, `admin/src/coding/admin-ui-work-item-pages.ts` (session detail), `admin/src/coding/session-documents.ts`
- `app-vitals/shipwright`: matching `*.unit.test.ts` / `*.smoke.test.ts`; catalogue and glossary

**Testing Strategy**: Layer: unit for renderers; smoke for the settings page.

---

### Feature 7: Tooltips on PRs and verification

**Priority**: Medium
**Requirements**: Standard tooltips on: PRs tabs (Open / Merged / Blocked); State; Review State (pending / in_progress / posted / approved); the claim heartbeat dot (fresh / aging / stale and what it means); PR-detail rows Staged, Skip Count, Claimed By vs Agent ID, Last Heartbeat, Review / Patch Cycles; verification cards: check statuses (passed / failed / skipped / timed out), "Environmental issues" and its reasons including "learned skip", By repo.

**Acceptance Criteria**:
- [ ] Unit test: PRs list, PR detail and the verification cards each output a standard tooltip for each help id listed for them, once per page.
- [ ] The heartbeat dot's one-word hover title remains; the column header carries the explanation.
- [ ] Drift guard passes for all new ids.

**Source Map**:
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-work-item-pages.ts` (PRs list, PR detail), `admin/src/coding/admin-ui-verification-cards.ts`
- `app-vitals/shipwright`: matching unit tests; catalogue and glossary

**Testing Strategy**: Layer: unit — pure renderers.

---

### Feature 8: Tooltips on system-cron settings and agent-detail cards

**Priority**: Medium
**Requirements**: In addition to the per-cron tooltip: Schedule (cron expression and timezone), Scope, Repositories (all vs only selected), title and description templates, repo badges (archived / not in the current listing), Recent runs and its Outcome, Commit and Metrics columns. On agent-detail cards: GitHub Installations states (in scope / discovered, not in scope / broken / pinned) and Phase Methodology (Phase, Subagent Type).

**Acceptance Criteria**:
- [ ] Smoke test: the system-crons settings page outputs a standard tooltip for each help id listed, once per page, alongside the per-cron tooltips.
- [ ] Unit test: both agent-detail cards output their tooltips.
- [ ] Drift guard passes for all new ids.

**Source Map**:
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-system-crons.ts`, `admin/src/coding/system-cron-form.ts`, `admin/src/coding/system-cron-runs.ts`, `admin/src/coding/admin-ui-agent-cards.ts`
- `app-vitals/shipwright`: matching tests; catalogue and glossary

**Testing Strategy**: Layer: smoke for the settings page; unit for the cards.

---

### Feature 9: Tooltips on platform admin pages

**Priority**: Medium
**Description**: Apply the standard to the pages the platform package renders: agents list, new-agent form, agent detail, and settings pages.

**Requirements**:
- A help catalogue in the platform admin package with the same shape (summary + glossary anchor), exported for consumers.
- Standard tooltips on: new-agent form Specialty, Runtime, review and patch author allowlists, the Personal Access Token vs GitHub App choice, App ID, Installation ID; agent detail System vs Custom crons, Schedule, Pre-check, Target, template Following / Detached, Agent Policy, Task Store Tokens, Owner & identities rows, Tools pattern, Plugins, Marketplaces Origin and Ref, Sync Manifest; settings: accounts Status and Trial expires, the deployment-wide fallback badge.
- Badges that today explain themselves with a hover title on every row (template, custom, disabled, from image, from Helm values, user can / cannot push, not on installation) lose the per-badge title; one standard tooltip on the column header or card title explains every value.
- Hover titles that name an icon-only control (Secret lock, record-voice button) and inline help paragraphs under form fields are unchanged.
- The glossary sections for these terms are published in Shipwright before the platform release that links to them.
- After the release is pinned in Shipwright, Shipwright's drift guard also checks that every platform catalogue anchor exists in the glossary (existence only — no word-for-word rule, so a platform wording change cannot break the automated version-bump PR).

**Acceptance Criteria**:
- [ ] Unit test (platform): each listed page section outputs a standard tooltip for each help id listed for it, once per page.
- [ ] Unit test (platform): the listed static explanatory badge titles no longer appear in rendered output, and the header tooltip that replaces them does.
- [ ] Unit test (platform): every catalogue summary is at most 280 characters and every link starts with the docs base constant.
- [ ] The platform's coding-boundary check and consumer-compatibility check pass.
- [ ] Drift-guard test (Shipwright): fails, naming the id, when a platform catalogue anchor has no glossary section — proven by a fixture case.
- [ ] In a browser, the new-agent form and each agent-detail section show tooltips that open on hover and focus and are not cut off.

**Technical Considerations**: Platform pages are hand-written template strings with no form-field helper, so each tooltip is placed individually. The platform's boundary gate forbids coding-specific concepts in platform code; platform catalogue wording must stay generic where the gate requires. Glossary text for platform terms lives in the Shipwright docs site, so this feature spans both repos and is sequenced accordingly.

**Source Map**:
- `app-vitals/agent`: `admin/src/admin-ui-pages.ts` — agents list, new-agent form, agent detail sections
- `app-vitals/agent`: `admin/src/admin-ui-templates-pages.ts`, `admin/src/admin-ui-accounts-pages.ts`, `admin/src/admin-ui-github-enterprise-pages.ts`, `admin/src/admin-ui-github-identity-pages.ts`, `admin/src/admin-ui-installation-repos-pages.ts` — settings and GitHub pages
- `app-vitals/agent`: `admin/src/admin-ui-help-catalogue.ts` — new catalogue
- `app-vitals/shipwright`: `site/src/content/docs/admin-console-glossary.mdx` — platform term sections
- `app-vitals/shipwright`: `scripts/help-catalogue-docs.unit.test.ts` — extend to the platform catalogue

**Testing Strategy**: Layer: unit — pure renderers in the platform; unit for the guard extension in Shipwright.

---

## Technical Constraints

- Admin pages are server-rendered template strings; no client framework. The tooltip stays CSS-only.
- Every tooltip's wording comes from a catalogue; none is written inline in a page.
- Every tooltip has a "Learn more" link to `shipwrightharness.com/docs/…`.
- One tooltip per term per page, placed on a header, filter label, card title or field label — never repeated per row.
- Platform package exports are additive-only; nothing existing is removed or renamed.
- The docs site is outside the Bun workspace; application code must not import from it.
- Both repositories are public-facing: generic wording only, no customer or internal names in tooltip text, glossary, tests or commit text.
- Test isolation rules apply: no module mocking, no global overrides; tests land with the code at the correct layer.
- Platform changes reach Shipwright only through a platform release and the automated version-bump PR.

## Scope

**In Scope**:
- The shared tooltip component and styles in the platform admin package.
- The glossary docs page, help catalogues in both repos, and drift guards.
- Converting existing explanatory tooltips on Shipwright-owned and platform admin pages.
- New tooltips on all surveyed admin pages, including the public task board.
- A short contributor section documenting the standard.

**Out of Scope**:
- The metrics dashboard (no edits).
- Hover titles that only reveal a full value (timestamps, full ids, dynamic reasons) and titles that name icon-only controls.
- Inline help paragraphs under form fields.
- Removing the old header-tooltip styles from the platform package.
- Escape-key dismissal or any JavaScript tooltip behaviour.
- A configurable docs address.
- The marketing site outside the one new docs page and one link.
- Two defects noticed in passing — task detail shows "Added" and "Created" from the same field, and the verification detail card shows a raw reason code instead of its label — to be filed separately.

## Priorities & Sequence

1. **Feature 1** (platform) — must be released and pinned in Shipwright before Features 3–8. Plan it as a task in `app-vitals/agent`; Shipwright consumers depend on it with the released gate if platform tasks are being stamped as released, otherwise a plain dependency plus a note to wait for the version bump.
2. **Feature 2** (Shipwright) — no dependency on Feature 1; can start in parallel. Seeds glossary sections for Feature 3 and for the platform terms Feature 9 needs.
3. **Feature 3** — after 1 (pinned) and 2.
4. **Features 4–8** — after 3; independent of each other, can run in parallel. Each lands its catalogue entries, glossary sections and tests together.
5. **Feature 9** — platform part after 1 and after its glossary sections are merged in Shipwright; the Shipwright guard extension after that platform release is pinned.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| 1 Shared component | unit | Pure string rendering and stylesheet content |
| 2 Glossary, catalogue, guard | unit + e2e | Text comparison against a docs file; one browser check that the page and an anchor resolve |
| 3 Convert existing tooltips | smoke + unit + content | Rendered pages through in-process requests; a content test bans the old mechanism |
| 4 Queue & Activity | unit | Pure renderers |
| 5 Tasks and public board | unit + smoke | Pure renderers; the public route contract |
| 6 Sessions and notifications | unit + smoke | Pure renderers; settings route |
| 7 PRs and verification | unit | Pure renderers |
| 8 System-cron settings and agent cards | smoke + unit | Settings route; card renderers |
| 9 Platform pages | unit | Pure renderers in the platform; guard extension in Shipwright |

## Resolved Decisions

- **Surfaces covered**: Shipwright-owned admin pages and platform admin pages; the metrics dashboard is excluded. — Rationale: owner's decision.
- **Component home**: the platform admin package. — Rationale: both platform and Shipwright pages need it; Shipwright already imports UI helpers from that package.
- **Docs links**: every tooltip carries one; missing docs are written. — Rationale: the link is part of the standard, not optional.
- **Link target**: one new glossary page; system crons keep their existing page. — Rationale: one simple anchoring rule and one guard, instead of fixed anchors scattered across many pages.
- **Existing non-tooltip help**: value-revealing hover titles and inline form help stay. — Rationale: they are not explanations of a term, or are already visible.
- **Repeated row badges**: per-badge hover titles are removed; one header tooltip explains all values. — Rationale: a single mechanism and a single copy of the wording.
- **Docs address**: fixed constant in the platform package. — Rationale: the platform already hardcodes the same domain once; no need for a new setting.
- **Coverage**: all surveyed labels, delivered page group by page group. — Rationale: owner's decision; each group ships and is reviewed on its own.
- **Wording check**: word-for-word for Shipwright-owned entries; existence-only for platform entries. — Rationale: the strict rule keeps one wording; the looser rule keeps the automated version-bump PR from failing on a platform wording edit.
- **Old header-tooltip styles**: left in the platform package, unused. — Rationale: additive-only export rule and an existing test that pins them.

## Success Criteria

- A user can hover or Tab to an ⓘ beside any non-obvious label on any admin page, read a one-to-three sentence explanation, and follow "Learn more" to that exact term in the public docs.
- Exactly one tooltip mechanism is in use for explanations across both repos' admin pages: no `header-tooltip` usage and no static explanatory hover titles remain on the pages in scope.
- Every tooltip's wording comes from a catalogue, and CI fails when a tooltip has no docs section or (for Shipwright-owned entries) the wording differs.
- The glossary page is live with a section for every catalogue entry.
- The metrics dashboard is unchanged, and all existing admin behaviour (sorting, filtering, collapsible cards, row links) works as before.
