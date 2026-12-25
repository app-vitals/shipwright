# Plan: security-patrol-generic-rules

Plans spec 1 (`PRODUCT-SPEC.md`): turn the security patrol into a generic, project-agnostic patrol driven by a per-repo security contract (`.shipwright/security.yml`), a class catalog grounded in OWASP Top 10:2025, SAST results read from the repo's own CI, and a first contract-driven check for broken access control. Readiness catalogue v3 ships with it.

## Design

Approach: new pure scripts and data files in the plugin, following the `suppressions.ts` pattern (loader, validator CLI, aggregate error type), plus new steps and rule ids in the two security skills. Nothing changes the task-store schema or the admin API.

**Where things live (verified against main on 2026-12-25)**
- Plugin markdown (skills, references, agents) is authored in `plugin-src/shipwright/` and generated into `plugins/shipwright/` by `bun run generate:plugin`; CI's drift gate (`bun run check:plugin`) fails on stale output. Every task that edits a skill or reference edits `plugin-src/`, regenerates, and commits both.
- Scripts stay in `plugins/shipwright/scripts/` (loader, SARIF parser, predicate, readiness detectors/catalogue).
- Skills: `plugin-src/shipwright/skills/security-scan/SKILL.md` (rule enum at Step 6, artifact steps 3.6/3.7, authz heuristics in Step 4, posture checks in Step 5, suppressions in Step 5.5) and `.../security-fix/SKILL.md` (Step 2 closed routing table, Step 3.5 suppression re-check, Step 4 routes). Both have `SKILL.content.test.ts` files that assert on the prose.
- Readiness: `plugins/shipwright/scripts/readiness-catalogue.ts` (ladder, `READINESS_CATALOGUE_VERSION` = 2 today), `readiness-detectors.ts` (checkout-based regex detectors), `readiness-patrol-agreement.integration.test.ts`, `docs/readiness.md` + `readiness.content.test.ts` (sync test), and `task-store/src/readiness-summary-service.ts` (`isOldCatalogue` marks older-version snapshots stale and drops them from trends).

**Contract** (`.shipwright/security.yml`, task 1.1): `version`, `auth` (model, default policy, public routes with reasons, route-source globs, sweep-test globs), `custom_rules` (id, free-text description, optional severity), `notes`; reserved sections for trust boundaries, secrets and audit trail are preserved, not acted on. Unknown keys are preserved and passed to the model as owner extensions; only structural errors fail validation. `SECURITY.md` prose is read as free-form context.

**Catalog** (task 2.1): one data file of classes (id, OWASP Top 10:2025 category, CWE ids, detection approach, precision tier, best-practice default, fix options with route auto/review/plan) plus a severity policy. It is the single source of defaults, SAST mapping targets and routing.

**Severity policy** (in the catalog, applied in 2.2, 2.3 and 3.1): missing-contract finding is low; access-control findings are high when a contract declares the auth model and medium when defaults alone drove the check; SAST findings keep the tool's severity and exist only for repos that publish a SARIF artifact. Severity feeds `no-critical-security-findings` (L3) and `no-high-security-finding-stale` (L4).

**Shared SAST predicate** (task 2.3): one pure function decides whether a repo's CI both runs a recognised SAST tool and uploads a named SARIF artifact. The patrol's `posture-sast-scan-missing` rule and the readiness `sast-scan-ci` detector (task 3.3) both call it, so a repo that runs a tool but has no artifact gets the same verdict from both.

**Readiness v3** (3.3, 3.4): add `security-contract-present` and `sast-scan-ci` at level 3 under `security-patrol`, bump the version to 3, mirror in `docs/readiness.md`, extend the agreement test. The bump makes every repo's v2 snapshot stale, which `isOldCatalogue` currently drops from trends; task 3.4 handles that explicitly.

## Deviations from the spec's sequence (assumptions confirmed with Dan)

- Features 2 and 3 also depend on the catalog task (2.1): the missing-contract starter reads catalog defaults and the SARIF mapper targets catalog classes.
- Feature 7 is split in two (3.3 catalogue/detectors/docs, 3.4 snapshot and trend handling) so the fleet-wide scoring change is reviewable on its own.

## Tasks

| Task | Repo | Depends on | Model |
|---|---|---|---|
| security-patrol-generic-rules-1.1 | app-vitals/shipwright | — | sonnet |
| security-patrol-generic-rules-2.1 | app-vitals/shipwright | 1.1 | sonnet |
| security-patrol-generic-rules-2.2 | app-vitals/shipwright | 1.1, 2.1 | sonnet |
| security-patrol-generic-rules-2.3 | app-vitals/shipwright | 1.1, 2.1, 2.2 | sonnet |
| security-patrol-generic-rules-3.1 | app-vitals/shipwright | 1.1, 2.1, 2.2, 2.3 | sonnet |
| security-patrol-generic-rules-3.2 | app-vitals/shipwright | 2.2, 2.3, 3.1, suppression-alias-match-1.1 | sonnet |
| security-patrol-generic-rules-3.3 | app-vitals/shipwright | 2.1, 2.2, 2.3 | sonnet |
| security-patrol-generic-rules-3.4 | app-vitals/shipwright | 3.3 | sonnet |

```
[PRIOR SESSIONS]
  └─ suppression-alias-match-1.1 [deployed]

[START]
  └─ 1.1 contract schema, loader, validator
        └─ 2.1 class catalog + severity policy
              ├─ 2.2 missing / incomplete contract findings
              │     └─ 3.1 access-control review (also needs 1.1, 2.1, 2.2, 2.3)
              ├─ 2.3 SAST SARIF ingestion + shared predicate
              └─ (2.2, 2.3, 3.1, suppression-alias-match-1.1) → 3.2 routing + suppression type
              └─ (2.1, 2.2, 2.3) → 3.3 readiness checks + catalogue v3
                                      └─ 3.4 snapshot / trend handling for v3
```

## Breaking Change Safety

Additive throughout: new files, new rule ids, new checks. A finding without aliases or a repo without a contract behaves as today. The one fleet-wide effect is deliberate and isolated in 3.3/3.4: the catalogue bump lowers the level of repos without a contract or SAST in CI and makes v2 snapshots stale. Safe to deploy standalone: yes for 1.1 to 3.2 and for 3.3. Task 3.3 changes scoring for every repo, so v2 snapshots go stale until repos are re-scored; 3.4 (which depends on 3.3) makes that visible and labeled, and should be reviewed right after 3.3.

## Dependency verification note

All edges are plain (merged). No `@released`/`@deployed` gate: shipwright tasks do not reliably carry those timestamps, and no task here needs upstream work to be live (the plugin ships through its own generation step and CI).

## Risks

- Tasks 2.2, 2.3, 3.1 and 3.2 all edit `security-scan/SKILL.md` (and 2.2, 3.1, 3.2 also `security-fix/SKILL.md`). They touch different steps, but to avoid rebase conflicts they are serialised as a chain 2.2 → 2.3 → 3.1 → 3.2 via dependency edges. Cost: 2.3 waits on 2.2, lengthening the critical path; 3.3 (readiness files only) still runs in parallel with 3.1/3.2.
- Route enumeration for the access-control review cannot be fully mechanical across frameworks (task 3.1): the model reads the route-source files against the contract, and each claimed finding is verified against the file before it is recorded.
- Contract and catalog text must stay generic: no project-specific identifiers (a denylist content test in 2.1 enforces it).

## Not carried

- Spec "Success Criteria: the patrol works on a repository containing none of this project's code" is carried by the generic fixture repo in 3.1's acceptance criteria rather than a separate task.
