<!-- shipwright: session=admin-ui-tooltips plan=1 -->
# Plan: admin-ui-tooltips

**Home repo**: app-vitals/shipwright · **Targets**: app-vitals/shipwright, app-vitals/agent
**Spec**: PRODUCT-SPEC.md (spec 1)

## Pass 1 — 2026-12-04 — specs 1

### Technical design

**Approach.** Promote the private `renderCronInfo` / `CRON_INFO_STYLE` pair in
`admin/src/coding/admin-ui-system-crons.ts` into a shared, CSS-only renderer in the platform
admin package (`app-vitals/agent`, `admin/src/admin-ui-info-tip.ts`, styles in `baseStyles()`).
Shipwright pages get their wording from a typed help catalogue
(`admin/src/coding/help-catalogue.ts`, entry = summary + anchor equal to id). Every entry has a
section in one new public docs page, `admin-console-glossary.mdx`, and a root-level drift guard
(generalised from `scripts/system-crons-docs.unit.test.ts`) compares the first paragraph of each
section to the summary word for word. Platform pages get an equivalent catalogue in the
platform package; Shipwright's guard checks only that each platform anchor exists.

**Business logic / views.** Pure server-rendered string changes. One tooltip per term per
page, on a header, filter label, card title or field label. No JavaScript.

**APIs / DB.** None.

**Source-map findings.** Every file in the spec's Source Map exists. `work-item-pages.ts` is
3,003 lines and carries tasks list/board/detail, PRs list/detail and session detail, so
F5, F6 and F7 are chained rather than parallel to avoid conflicts. The platform exports are
additive-only; the old header-tooltip styles stay.

**Release gating.** Tasks in `app-vitals/agent` are not stamped `releasedAt` (0 of 4 merged),
so an `@released` edge would block forever. Plain edges are used; tasks that need a pinned
platform version begin with a precondition check and mark themselves blocked if the pinned
`@app-vitals/agent-admin` lacks the export. `/unblock` retries once the automated bump PR lands.

**Test layers.** Per the spec's Testing Strategy: unit for pure renderers, catalogue shape and
the guard; smoke for rendered pages and the public route; content test for the ban; one
Playwright spec for the glossary page. No module mocking, no global overrides.

### Tasks

| ID | Repo | Title | Deps | Layer | Hrs | Cx | Model |
|----|------|-------|------|-------|-----|----|-------|
| admin-ui-tooltips-1.1 | agent | feat: add shared info tooltip renderer and styles | — | Shared | 4 | 3 | sonnet |
| admin-ui-tooltips-2.1 | shipwright | docs: add admin console glossary page and tooltip contributor docs | — | Shared | 3 | 3 | sonnet |
| admin-ui-tooltips-2.2 | shipwright | feat: add help catalogue and glossary drift guard | 2.1 | Shared | 5 | 4 | sonnet |
| admin-ui-tooltips-3.1 | shipwright | feat: render help tooltips through the shared component and ban the old mechanism | 1.1, 2.1, 2.2 | Frontend | 6 | 4 | sonnet |
| admin-ui-tooltips-4.1 | shipwright | feat: add tooltips to Queue & Activity pages | 3.1 | Frontend | 4 | 3 | sonnet |
| admin-ui-tooltips-5.1 | shipwright | feat: add tooltips to tasks list, board and public board | 3.1 | Frontend | 5 | 4 | sonnet |
| admin-ui-tooltips-5.2 | shipwright | feat: add tooltips to task detail and review card | 5.1 | Frontend | 4 | 3 | sonnet |
| admin-ui-tooltips-6.1 | shipwright | feat: add tooltips to sessions and notification settings | 5.2 | Frontend | 5 | 4 | sonnet |
| admin-ui-tooltips-7.1 | shipwright | feat: add tooltips to PRs and verification cards | 6.1 | Frontend | 5 | 4 | sonnet |
| admin-ui-tooltips-8.1 | shipwright | feat: add tooltips to system-cron settings and agent-detail cards | 3.1 | Frontend | 5 | 3 | sonnet |
| admin-ui-tooltips-9.1 | shipwright | docs: add glossary sections for platform admin terms | 2.1 | Shared | 3 | 2 | haiku |
| admin-ui-tooltips-9.2 | agent | feat: add platform help catalogue, agents list and new-agent form tooltips | 1.1, 9.1 | Frontend | 5 | 4 | sonnet |
| admin-ui-tooltips-9.3 | agent | feat: add agent detail tooltips and drop per-badge titles | 9.2 | Frontend | 5 | 4 | sonnet |
| admin-ui-tooltips-9.4 | agent | feat: add tooltips to settings and GitHub pages | 9.2 | Frontend | 4 | 3 | sonnet |
| admin-ui-tooltips-9.5 | shipwright | feat: extend drift guard to the platform help catalogue | 9.2, 9.3, 9.4 | Shared | 3 | 3 | sonnet |

### Dependency Map

```
[START]
  ├─ 1.1 shared tooltip (agent)
  │     ├─ 3.1 (needs 1.1 pinned, 2.1, 2.2)
  │     └─ 9.2 (needs 9.1)
  └─ 2.1 glossary page
        ├─ 2.2 catalogue + guard ── 3.1 ── 4.1
        │                            ├──── 5.1 ── 5.2 ── 6.1 ── 7.1
        │                            └──── 8.1
        └─ 9.1 platform glossary ── 9.2 ── 9.3 ──┐
                                        └─ 9.4 ──┴─ 9.5 (needs 9.2-9.4 released and pinned)
```

| Task | Depends on | Blocks | HITL |
|------|------------|--------|------|
| 1.1 | — | 3.1, 9.2 | |
| 2.1 | — | 2.2, 3.1, 9.1 | |
| 2.2 | 2.1 | 3.1 | |
| 3.1 | 1.1, 2.1, 2.2 | 4.1, 5.1, 8.1 | |
| 4.1 | 3.1 | — | |
| 5.1 | 3.1 | 5.2 | |
| 5.2 | 5.1 | 6.1 | |
| 6.1 | 5.2 | 7.1 | |
| 7.1 | 6.1 | — | |
| 8.1 | 3.1 | — | |
| 9.1 | 2.1 | 9.2 | |
| 9.2 | 1.1, 9.1 | 9.3, 9.4 | |
| 9.3 | 9.2 | 9.5 | |
| 9.4 | 9.2 | 9.5 | |
| 9.5 | 9.2, 9.3, 9.4 | — | |

### Breaking Change Safety

All changes are additive to the platform package (new module, new stylesheet rules, new
catalogue). The only removals are in Shipwright: the page-local cron tooltip style block, the
`data-cron-info` markup and the `header-tooltip` usage, each removed in the same task that
updates every consumer and test (3.1). Per-badge titles on platform pages are removed in 9.3
together with their tests. Safe to deploy standalone: yes for every task.

Not carried:
- "`task ci` passes" and similar merge-gate statements: enforced by the repo's merge gate.
- "The metrics dashboard is unchanged": no task touches it; not separately asserted.
- Docs-site live ("glossary page is live"): the site deploys on merge to main; 2.1's browser
  test proves it builds and an anchor resolves.

### Decision Log

- Render helper placement: defaulted to 3.1, not 2.2 — the helper imports the shared renderer, which is unavailable until 1.1 is released and pinned, and spec says F2 has no F1 dependency.
- Release gate: defaulted to plain edges plus a precondition check in 3.1 and 9.5 — `app-vitals/agent` tasks are not stamped `releasedAt`; confirmed with the requester.
- F5, F6, F7 serialized (5.1 → 5.2 → 6.1 → 7.1) despite the spec calling them independent — all edit `work-item-pages.ts`; avoids repeated conflicts.
- F5 split into list/board/public (5.1) and detail/review card (5.2); F9 split into glossary (9.1), three platform tasks (9.2–9.4) and the guard extension (9.5) — keeps each PR reviewable.
- 9.1 precedes the platform catalogue (9.2): glossary anchors are fixed first, as the spec requires glossary sections to be published before the platform release links to them.
