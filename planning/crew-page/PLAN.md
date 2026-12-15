# Plan: crew-page

Home repo: app-vitals/shipwright. Spec: PRODUCT-SPEC.md (spec 1).

## Pass 1 — 2026-11-27 — specs 1

### Design
Pure static marketing work in `site/`, no API/DB layers.
- `site/src/consts.ts`: add `CREW_APPLY_URL` beside `BOOKING_URL`, with `utm_source=shipwrightharness&utm_content=crew_page`. Placeholder value until the Kit URL exists.
- `site/src/pages/crew.astro`: BaseLayout + brand.css tokens, modelled on `story.astro`. Copy verbatim from the spec. Apply CTA is a plain `<a>`; no `<form>`, no email input (MESSAGING.md §4). Members list from a frontmatter array, empty state at launch.
- `site/src/components/SiteFooter.astro`: add `Crew` -> `/crew/` next to GitHub Discussions (both variants). Header nav untouched.
- `README.md`: one bullet after "Have us run it on your pipeline" in "See it in the wild".
- `site/tests/crew.spec.ts`: Playwright, same pattern as `story.spec.ts` (h1, three level headings in order, CTA href + utm_content, no form/email input, `expectNoRuntimeJsBeyondAnalytics`, footer link).
- Sitemap: automatic via `@astrojs/sitemap`; verified with a build check.

Test layers: e2e (Playwright) only; no unit/integration change.

### Tasks
| Task | Title | Depends on | HITL | Model |
|---|---|---|---|---|
| CRW-1.1 | feat: add /crew/ page, CREW_APPLY_URL const, footer link and Playwright spec | none | | sonnet |
| CRW-1.2 | docs: add Join the crew bullet to README | none (bundled on same branch) | | sonnet (bundle) |
| CRW-2.1 | chore: create Kit crew-applicant form and set CREW_APPLY_URL | CRW-1.1 | HITL | sonnet |

```
[START]
  ├─ CRW-1.1
  │     └─ CRW-2.1 (HITL)
  └─ CRW-1.2 (same branch as 1.1)
```

### Breaking Change Safety
All additive. Safe to deploy standalone: yes. The PR must stay draft until CRW-2.1 supplies the real Kit URL; CRW-2.1 pushes to the same branch (bundle), so the bundle gate holds the merge until it reaches pr_open.

### Not carried
- Newsletter exclusion segment (`crew-applicant` and not a subscriber) and GA4/Kit measurement: owned by Saul on the newsletter draft cron, not code.
- First 3-5 invites, swag, members list content: out of scope per spec.

## Decision Log
- Spec's "policy conflict" with MESSAGING.md: already resolved in the spec (link out, no embedded form); defaulted to adopting it as written.
- Task split: defaulted to one bundled branch `feat/crew-page` for page+README, and a separate HITL task for the Kit UI step — it needs a human and the spec says to keep the PR draft until then.
- Placeholder URL: defaulted to a clearly-marked Kit placeholder with the required UTMs so the spec's href assertion passes before the real URL lands.
- Owner: dan@app-vitals.com (from the originating PRD task).

## Pass 2 — 2026-12-15 — specs 2

### Design
Static `site/` work plus Kit configuration; no API/DB.
- `site/brand/MESSAGING.md` §4: narrow the email-capture rule to allow application forms (CRW-3.1).
- Kit custom fields for the three non-standard answers, field keys recorded (CRW-3.2, HITL).
- `site/src/pages/crew.astro`: replace the `CREW_APPLY_URL` link/"Applications open soon" branch with a plain POST form to `https://app.kit.com/forms/10334746/subscriptions` (`email_address`, `first_name`, `fields[...]`). Add `site/src/pages/crew/thanks.astro` (BaseLayout, brand tokens, zero JS). Remove `CREW_APPLY_URL` from `consts.ts`. Update the header comment in `crew.astro` (CRW-3.3).
- `site/tests/crew.spec.ts`: replace the CTA/coming-soon test and the no-form test with form assertions (action URL, required fields, submit label); add a thanks-page test (200, h1, noindex not required, no runtime JS beyond analytics).
- Kit settings: success redirect to `/crew/thanks/`, reworded confirmation email, double opt-in kept, form-based applicant segment (CRW-3.4, HITL, after the page is deployed).

Test layers: e2e (Playwright) only.

### Tasks
| Task | Title | Depends on | HITL | Model |
|---|---|---|---|---|
| CRW-3.1 | docs: allow application forms in MESSAGING.md email-capture rule | none | | haiku |
| CRW-3.2 | chore: create Kit custom fields for crew application | none | HITL | sonnet |
| CRW-3.3 | feat: inline crew application form and /crew/thanks/ page | CRW-3.1, CRW-3.2 | | sonnet |
| CRW-3.4 | chore: set Kit redirect, confirmation email and applicant segment | CRW-3.3@deployed | HITL | sonnet |

```
[START]
  ├─ CRW-3.1 ─┐
  └─ CRW-3.2 ─┴─ CRW-3.3 ─ CRW-3.4 (@deployed)
```

### Breaking Change Safety
Removing `CREW_APPLY_URL` is a removal: its only consumers are `crew.astro` and `crew.spec.ts`, both updated atomically in CRW-3.3. Safe to deploy standalone: yes for all tasks. CRW-3.3 depends on CRW-3.2 so submissions never drop fields.

### Not carried
- Newsletter exclusion segment: Saul, not code (spec 2 out of scope).
- Spec 1's "no form" constraint is superseded by the §4 amendment (CRW-3.1).

### Decision Log
- Kit tag dropped: tagging needs a paid plan; applicants identified by form 10334746 membership instead.
- Double opt-in kept on (Dan approved) with application-framed confirmation email.
- Thank-you page lives on our site, not Kit's hosted success page.
- Response-time promise ("within a week or so") is a placeholder Dan can adjust in review.
- Plain edge for CRW-3.3 on CRW-3.2; `@deployed` on CRW-3.4 because the Kit redirect target must be live (shipwright tasks reach deployed: CRW-1.1, CRW-1.2).

## Pass 3 — 2026-12-15 — specs 3

### Design
Static `site/` page plus one Kit setting; no API/DB.
- `site/src/pages/crew/confirmed.astro`: mirror `thanks.astro` (BaseLayout, brand tokens, zero JS), spec copy, Discussions link (reuse the footer's URL; hoist to `consts.ts` only if it is cheap and low-risk).
- `site/tests/crew.spec.ts`: add a confirmed-page test (200, h1, Discussions link, no runtime JS beyond analytics), same shape as the thanks-page test.
- Kit confirmation-page setting (CRW-4.2, HITL, after deploy).

Test layers: e2e (Playwright) only.

### Tasks
| Task | Title | Depends on | HITL | Model |
|---|---|---|---|---|
| CRW-4.1 | feat: add /crew/confirmed/ page for the post-confirmation redirect | none | | haiku |
| CRW-4.2 | chore: set Kit confirmation page to /crew/confirmed/ | CRW-4.1@deployed | HITL | haiku |

### Breaking Change Safety
Additive only. Safe to deploy standalone: yes.

### Decision Log
- Own-site page rather than Kit's default confirmation page, matching the thanks-page approach (Dan approved the copy).
- `@deployed` edge on CRW-4.2: shipwright tasks reach deployed (CRW-3.3).
