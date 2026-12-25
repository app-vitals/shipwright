# Plan: suppression-alias-match

Make the security patrol's suppressions (`.shipwright/suppressions.yml`) match an advisory under any of its IDs, then record the three accepted risks the patrol keeps re-reporting.

## Problem

`scripts/suppressions.ts` `keyMatches` compares `finding.cve` to the entry's `cve` as an exact, case-insensitive string. The ID a finding carries depends on the scanner: the osv-cve path records the `CVE-*` entry of the advisory's `aliases` (falling back to the primary id), while grype-cve findings carry whatever id grype reports (often `GHSA-*`), and Go advisories use `GO-*` ids. So a suppression keyed on one ID does not hide the same advisory reported under another, and accepted risks come back as repeat patrol noise. `security-fix` Step 3.5 has the same limit and is worse off: it parses the match key from the finding *description* in the task store, which holds only one ID.

## Design

- **Finding shape:** add an optional `aliases: string[]` to `Finding`. A finding's candidate IDs are `{cve} + aliases`.
- **Matching:** for the `osv` and `grype` rules, an entry's `cve` matches when it equals (case-insensitive) any candidate ID. `package` stays an exact compare. Other rules are unchanged. The suppressions file schema does not change: `cve` already accepts any advisory id string.
- **Scan (security-scan Step 5.5):** when building candidates from osv/grype output, include the advisory's full alias list in `aliases`.
- **Recorded findings (security-scan Step 6 and security-fix Step 3.5):** the store keeps only the finding description, so the description must carry the aliases in a parseable form (e.g. `CVE-2026-139877 (GHSA-f763-mv98-7rv9) mysql2@3.24.4 (fixed in 3.25.0)`), and security-fix's candidate builder parses them back into `aliases`. Existing recorded findings without the alias suffix keep matching on their single id.
- **Tests:** unit tests for alias matching (CVE entry vs GHSA finding, GHSA entry vs CVE finding, GO id, case-insensitivity, no match on a different package, expired entry still skipped), plus the existing content tests for the skill/reference prose.

Breaking change scan: additive. A finding with no `aliases` behaves exactly as today. Safe to deploy standalone: yes.

## Tasks

| Task | Repo | Depends on | Model |
|---|---|---|---|
| suppression-alias-match-1.1 | app-vitals/shipwright | — | sonnet |
| suppression-alias-match-2.1 | app-vitals/shipwright | 1.1 | haiku |
| suppression-alias-match-2.2 | app-vitals/vitals-os | 1.1 | haiku |

```
[START]
  └─ suppression-alias-match-1.1: alias-aware matching (script, schema doc, scan + fix prose, tests)
        ├─ 2.1: shipwright domutils accepted_risk entries
        └─ 2.2: vitals-os xlsx + x/crypto accepted_risk entries
```

## Accepted risks being recorded (approved by Dan, 2026-12-25)

All `accepted_risk`, `addedBy: dmcaulay`, `date: 2026-12-25`, `expires: 2027-03-25` (the 90-day default; the entry resurfaces then and forces a re-decision).

| Repo | Advisory | Package | Reason | Revisit trigger |
|---|---|---|---|---|
| shipwright | domutils: GHSA-42h4-gpjh-8xhf (CVE-2026-145165), GHSA-67qx-9g9r-35qr (CVE-2026-145164), High, DoS | domutils | Transitive via svgo 4.1.0 -> css-select 6.0.0 (pins domutils ^3.2.2). Fix needs css-select 7 (domutils ^4.0.2); no supported upgrade path. Build-time only (marketing-site svgo over our own assets), availability impact only. | svgo moves to css-select 7 |
| vitals-os | xlsx: GHSA-4r6h-8v6p-xvw6, GHSA-5pgg-2g8v-p4x9 | xlsx | No patched version exists (installed from the SheetJS CDN tarball, 0.20.3). | A patched release, or replacing the dependency |
| vitals-os | GO-2026-5932 | golang.org/x/crypto | Indirect dependency in test-only go.mod files (infra/**/test). Fix exists only as a pseudo-version (0.58.1-0.20261009...), no tagged release. | A tagged release |

## Out of scope

- The patrol's blocked-system-cron stall (separate change).
- Making the patrol propose suppressions itself (see the audit-rules design work).
