<!-- shipwright: session=security-patrol-generic-rules repos=app-vitals/shipwright spec=0001 -->
# Generic Security Patrol — Product Specification

**Date**: 2026-12-25
**Session**: security-patrol-generic-rules
**Repos**: app-vitals/shipwright
**Status**: Draft

## Overview

Extend the security patrol from a fixed set of scanner and posture checks into a generic, project-agnostic patrol. It gains a catalog of vulnerability classes grounded in OWASP Top 10:2025, a per-repo security contract (`.shipwright/security.yml`, with `SECURITY.md` as free-form context), ingestion of the repo's own SAST results, and a first contract-driven check for broken access control. Findings carry proposed fix options and an auto, review or plan route. It must work for any software project and must not name any App Vitals code, routes or helpers.

## Problem Statement

The December 2026 security audit found about 16 classes of issue across the agent and shipwright repos, mostly application-logic problems: route authorization gaps, over-broad credentials, lenient crypto, weak session handling, fail-open behaviour and missing audit trails. The patrol detects only a sliver of that: secrets, dependency and image CVEs, workflow lint, timing-unsafe compares, and the existence of a `SECURITY.md`. Its `authz-missing-check` rule is a single sentence of heuristics with no notion of what a repo's auth model is, and the patrol never reads `SECURITY.md` at all, so it cannot tell an intentionally public route from a missing check. Findings give a location and a rule, not best-practice options, and the fix-routing table is closed, so every new rule needs hand edits in two skills.

## Users & Context

- **Repo owners and maintainers** write `.shipwright/security.yml` and `SECURITY.md` to describe what is true of their repo (auth model, public routes, custom rules) and use findings to decide what to fix. They are not necessarily Shipwright experts and may run any language or framework.
- **Reviewers of security tasks** (humans handling review- and plan-routed findings) need each finding to say what the issue class is, why it matters, and which fix options exist, with a recommendation.
- **The patrol and `security-fix` agents** consume the contract, the catalog and SAST results to detect, route and queue work.

---

## Features

### Feature 1: Security contract schema and loader

**Priority**: High
**Description**: Define `.shipwright/security.yml` as the structured per-repo security contract and ship a loader and validator that every patrol check reads it through. The file extends, never replaces, `SECURITY.md`; the markdown file stays the human document and its prose is read as free-form context.

**User Stories**:
- As a repo owner, I want to declare my auth model and public routes in one structured file so that the patrol stops guessing.
- As a repo owner, I want to add my own keys and free-text rules so that project-specific concerns are checked too.

**Requirements**:
- The file has a `version` and a defined set of v1 sections: `auth` (model, default policy, declared public routes each with a reason, route-source globs, existing sweep-test globs), `custom_rules` (owner-defined checks: id, free-text description, optional severity), and `notes` (free text). Sections for trust boundaries, secret handling and audit trail are reserved names, accepted and preserved but not acted on in v1.
- Unknown top-level keys and unknown keys inside known sections are preserved and passed to the model as owner extensions, never rejected. Only structural errors (wrong types for known keys, missing `version`) fail validation.
- A loader returns the parsed contract, the list of missing recommended sections, and the raw `SECURITY.md` prose; a CLI mode validates a file (exit 0 or non-zero with every error listed), matching the pattern of the suppressions script.
- A missing file is valid: the loader returns "no contract" and callers fall back to best-practice defaults (Feature 2). An invalid file never aborts a scan; it is reported as a finding and treated as "no contract".
- A schema reference document describes every key with an example and states the extension rules.

**Acceptance Criteria**:
- [ ] A valid v1 file parses; unknown keys round-trip through the loader unchanged
- [ ] Wrong types for known keys, a missing `version` and malformed YAML each produce an error naming the key path
- [ ] A missing file returns "no contract" without throwing
- [ ] `bun <script> --validate .shipwright/security.yml` exits 0 on valid and non-zero with all errors on invalid
- [ ] Unit tests cover the cases above plus custom-rule parsing and reserved-section preservation

**Technical Considerations**: Follow `scripts/suppressions.ts` and `references/suppressions-schema.md` for file shape, error reporting (`SuppressionsError`-style aggregate error), CLI conventions and the injectable clock where dates matter.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/scripts/suppressions.ts` — pattern to follow
- `app-vitals/shipwright`: `plugin-src/shipwright/references/suppressions-schema.md` — pattern for the schema doc
- `app-vitals/shipwright`: `plugins/shipwright/scripts/security-contract.ts` — new loader/validator
- `app-vitals/shipwright`: `plugin-src/shipwright/references/security-contract-schema.md` — new schema reference

**Testing Strategy**: Layer: unit — pure parsing and validation with fixture files, no I/O beyond reading fixtures.

---

### Feature 2: Missing and incomplete contract findings with a starter proposal

**Priority**: High
**Description**: When a repo has no contract, the patrol runs every check with best-practice defaults and records one low-severity finding that proposes a starter `.shipwright/security.yml`. When a contract exists but lacks keys a check needs, the patrol records a review-routed finding naming the missing keys and skips only the checks that depend on them, with a note.

**User Stories**:
- As a repo owner with no contract, I want the patrol to propose a starter file based on my code so that I can fill it in instead of writing it from scratch.

**Requirements**:
- New posture rule `posture-security-contract-missing` (low severity), recorded once per repo per run, with a starter file generated from what the patrol can observe (route-source globs found, apparent auth mechanism per route group). The starter is a proposal in the finding, never written to the repo by the patrol.
- New rule for incomplete contracts (`posture-security-contract-incomplete`, review route) listing each missing key and the check it disables.
- Best-practice defaults when no contract or key is present: routes require authentication unless declared public; cookies carry `Secure`, `HttpOnly` and `SameSite`; secrets are not lenient on decrypt failure. Defaults are defined once in the catalog (Feature 4), not per rule.
- Skipped checks are listed in the scan summary, the way tool-skipped notes are today.
- The existing `posture-security-md-missing` check is unchanged; the new rules complement it.

**Acceptance Criteria**:
- [ ] A repo with no `.shipwright/security.yml` yields exactly one `posture-security-contract-missing` finding containing a starter file proposal, and the generic checks still run
- [ ] A contract that omits `auth.public_routes` yields a `posture-security-contract-incomplete` finding naming it and the Feature 5 check it limits
- [ ] The scan summary lists each check skipped for a missing key
- [ ] Content tests assert the new rules appear in the security-scan rule list and the Step 6 record shape

**Technical Considerations**: security-scan Step 6's rule enum and security-fix Step 2's routing table are both closed lists; new rules need entries in both (Feature 6).

**Source Map**:
- `app-vitals/shipwright`: `plugin-src/shipwright/skills/security-scan/SKILL.md` — new steps and rule ids (posture checks near line 412)
- `app-vitals/shipwright`: `plugin-src/shipwright/skills/security-fix/SKILL.md` — routing for the new rules

**Testing Strategy**: Layer: unit — loader logic plus content tests on skill prose; no live scan.

---

### Feature 3: SAST artifact ingestion (tool-agnostic)

**Priority**: High
**Description**: The patrol ingests the repo's own SAST results from CI the same way it already reads the `image-scan` and `dependency-scan` artifacts, records findings mapped to catalog classes, and records a posture finding when no SAST artifact is produced. It does not install or run a scanner.

**User Stories**:
- As a repo owner, I want to use the SAST tool I already run (CodeQL, Semgrep or another) so that I do not adopt a new one for the patrol.

**Requirements**:
- Read a named CI artifact containing SARIF 2.1.0, the standard report format both CodeQL and Semgrep emit. Map each result's rule to a catalog class using the rule's CWE and OWASP tags, with a configurable mapping in the contract for unmapped rules; unmapped results are recorded under a generic class with the tool's own rule id.
- New posture rules `posture-sast-scan-missing` and `posture-sast-scan-stale`, modeled on `posture-image-scan-missing` and `-stale`, including the "inconclusive, never resolve existing findings on a skipped read" behaviour.
- Findings follow the existing record shape. SAST findings keep the tool's own severity (the dependency-scan rule of recording only High or Critical findings that have a fix does not apply to them), and low-precision results are recorded only when the contract opts in (precision tiering, Feature 4).
- A failed artifact download is a skip, never a crash.

**Acceptance Criteria**:
- [ ] A SARIF fixture with CodeQL-style and Semgrep-style results produces findings mapped to the expected catalog classes
- [ ] A repo with no SAST artifact yields `posture-sast-scan-missing`; a stale artifact yields `-stale`
- [ ] A failed or unparseable download is counted as a skipped tool and resolves nothing
- [ ] Unit tests cover mapping by CWE tag, the contract override, and the unmapped fallback

**Technical Considerations**: Follow security-scan Steps 3.6 and 3.7 (artifact discovery via `gh run list` / `gh run download`, skip handling) for structure.

**Source Map**:
- `app-vitals/shipwright`: `plugin-src/shipwright/skills/security-scan/SKILL.md` — artifact steps (3.6, 3.7) to extend
- `app-vitals/shipwright`: `plugins/shipwright/scripts/sast-ingest.ts` — new SARIF parser and class mapper

**Testing Strategy**: Layer: unit — SARIF fixtures through the parser; artifact download paths are covered by skill content tests, not live runs.

---

### Feature 4: Vulnerability-class catalog with fix options

**Priority**: High
**Description**: A generic, versioned catalog of vulnerability classes, shipped with the plugin, that every rule, SAST mapping and finding refers to. Each class carries what the audit and the standards teach: how to detect it, the best practice, and a short list of fix options with a recommended route.

**User Stories**:
- As a reviewer, I want each finding to state the class, why it matters and the fix options with a recommendation so that I can decide quickly.

**Requirements**:
- A structured catalog file (one entry per class) with: stable class id, name, OWASP Top 10:2025 category and CWE ids, detection approach (SAST-mapped, contract-driven review, posture check or manual), precision tier (high, medium or opt-in), best-practice default, and fix options (each with a short description and route auto, review or plan).
- The v1 catalog seeds the audit's classes mapped onto OWASP A01 to A10 (including A10 Mishandling of Exceptional Conditions for fail-open handling), using only generic wording. Classes with no mechanical detection are present as review prompts, not detections.
- Precision tiering: a rule below the default tier is recorded only when the contract opts in via a key, so noisy rules stay opt-in.
- A content test enforces that no catalog or rule text names repo-specific identifiers.

**Acceptance Criteria**:
- [ ] The catalog parses against a schema; every class has OWASP and fix-option fields
- [ ] Every v1 audit class is represented or explicitly listed as not detectable
- [ ] A test fails if catalog text contains a configured denylist of project-specific names
- [ ] Findings produced by Features 2, 3 and 5 reference a catalog class id

**Technical Considerations**: This is the single source of defaults for Features 2 and 5 and the routing source for Feature 6; keep it data, not prose, so rules and routing read it.

**Source Map**:
- `app-vitals/shipwright`: `plugin-src/shipwright/references/security-catalog.yml` — new catalog
- `app-vitals/shipwright`: `plugin-src/shipwright/references/security-catalog-schema.md` — new schema doc

**Testing Strategy**: Layer: unit — schema validation and denylist test over the catalog file.

---

### Feature 5: Access-control review (A01 pilot)

**Priority**: High
**Description**: A contract-driven review that compares the repo's declared auth model and public routes against its actual routes and records findings with proposed options. It is the first end-to-end class and proves the contract design.

**User Stories**:
- As a repo owner, I want the patrol to tell me when a route has no authentication and is not declared public so that gaps are caught as the code changes.

**Requirements**:
- Using `auth.route_sources` (or discovered route files when absent), enumerate routes and the authentication each applies; flag a route that is neither covered by the declared model nor listed in `auth.public_routes` (rule `access-control-undeclared-route`), and a declared public route whose reason is missing.
- Sweep-coverage check: when the contract lists sweep-test globs, flag any route module with no sweep test beside it (`access-control-sweep-missing`); when none are listed, propose adopting one as a fix option.
- Evaluate each owner `custom_rules` entry that targets access control as a free-text review prompt against the code, recorded as review-routed findings.
- Every finding carries the catalog class, evidence (file and route), and fix options with a recommended route. With no contract, the best-practice default (deny unless declared public) applies and routes default to review.
- Findings are never auto-routed unless the catalog marks the fix option as mechanical and a single precedent exists.

**Acceptance Criteria**:
- [ ] A fixture repo with an undeclared unauthenticated route produces one `access-control-undeclared-route` finding with options; the same route listed in `public_routes` produces none
- [ ] A fixture route module with no sweep test produces `access-control-sweep-missing`
- [ ] A custom access-control rule in the contract is evaluated and recorded as a review finding
- [ ] With no contract, the deny-by-default behaviour applies and the missing-contract finding is also recorded
- [ ] The rule text and fixtures use generic framework-neutral names

**Technical Considerations**: Route enumeration cannot be perfectly mechanical across frameworks; v1 uses the model to read the route-source files against the contract, then verifies each claimed finding against the file before recording (the existing pre-filing verification pattern in security-fix).

**Source Map**:
- `app-vitals/shipwright`: `plugin-src/shipwright/skills/security-scan/SKILL.md` — replace the single-sentence `authz-missing-check` heuristics with this check
- `app-vitals/shipwright`: `plugin-src/shipwright/skills/security-fix/SKILL.md` — routing for the new access-control rules

**Testing Strategy**: Layer: integration — fixture repos exercised through the check's verification helpers; the model review itself is covered by content tests on the prose.

---

### Feature 6: Routing, suppression and finding options for the new rules

**Priority**: Medium
**Description**: Wire the new rules into `security-fix` routing and `.shipwright/suppressions.yml`, and carry the proposed options into queued tasks.

**Requirements**:
- Add the new rule ids to security-scan's rule list and to security-fix's routing table, with routes drawn from the catalog (never `auto` unless the catalog says so).
- Queued tasks include the class, the evidence and the fix options with the recommended one, so a dev-task or reviewer does not re-derive them.
- Add a suppression rule type for contract-driven findings with a stable match key (class id plus path), so an accepted risk can be recorded the same way as dependency advisories.
- Sequence after `suppression-alias-match`, which touches the same two skills and the suppression schema.

**Acceptance Criteria**:
- [ ] Every new rule id appears in both the scan rule list and the fix routing table (content test)
- [ ] A queued task for an access-control finding contains the class, evidence and options
- [ ] A suppression entry for a contract-driven finding matches and suppresses it; an expired entry does not

**Source Map**:
- `app-vitals/shipwright`: `plugin-src/shipwright/skills/security-fix/SKILL.md` — Step 2 routing table
- `app-vitals/shipwright`: `plugins/shipwright/scripts/suppressions.ts` — new rule type and match key
- `app-vitals/shipwright`: `plugin-src/shipwright/references/suppressions-schema.md` — document it

**Testing Strategy**: Layer: unit — suppression matching; content tests for the routing table.

### Feature 7: Agent-readiness alignment (catalogue v3)

**Priority**: Medium
**Description**: Keep the readiness ladder in step with the new patrol: set severities with the ladder in mind, add two security-patrol-owned checks, and bump the catalogue version. This is a second pass on the patrol and an early experiment, so the catalogue changes ship with it.

**User Stories**:
- As a repo owner, I want the readiness score to reflect whether my repo has a security contract and SAST in CI so that the score matches what the patrol checks.

**Requirements**:
- Severity policy (recorded in the catalog, Feature 4): the missing-contract finding is low and never affects the ladder. Access-control findings are high when the repo has a contract that declares the auth model (the finding is confident) and medium when the check relied on defaults only. SAST findings keep the tool's severity, and are recorded only for repos that publish a SARIF artifact.
- Two new checks owned by `security-patrol`, both at level 3: `security-contract-present` (a valid `.shipwright/security.yml` exists) and `sast-scan-ci` (a CI workflow runs a recognised SAST tool, e.g. CodeQL or Semgrep, with the pass/fail predicate, not just the recognised tool list, kept in one place and shared with the patrol's `posture-sast-scan-missing` rule, so a repo that runs CodeQL but uploads only to code scanning, with no named SARIF artifact, gets the same verdict from both; if the patrol cannot share the predicate, split out a separate "runs but no artifact" rule instead).
- Both are checkout-based detectors in the existing detector framework, and each must agree with its patrol rule (`posture-security-contract-missing`, `posture-sast-scan-missing`); the existing patrol-agreement integration test is extended to cover them.
- `READINESS_CATALOGUE_VERSION` moves from 2 to 3. `docs/readiness.md` and the catalogue are updated together so the content test that keeps them in sync passes. Snapshot and dashboard code that reads the catalogue version handles v3 and does not mix v2 and v3 scores in one trend without labeling the change. Note that `isOldCatalogue` in `task-store/src/readiness-summary-service.ts` marks older-version snapshots stale and drops them from trends, so the bump makes every repo's existing snapshot stale and blanks v2 history until each repo is re-scored; this service must label or handle that explicitly, not only the dashboard.
- Effect on existing repos is stated: repos without a contract or SAST in CI drop below level 3 until they adopt them. This is the intended signal for this second pass.

**Acceptance Criteria**:
- [ ] The catalogue lists `security-contract-present` and `sast-scan-ci` at level 3 under `security-patrol`, `READINESS_CATALOGUE_VERSION` is 3, and `docs/readiness.md` matches (content test passes)
- [ ] Each detector returns pass for a fixture with the artifact and fail for one without, and agrees with its patrol rule in the agreement test
- [ ] A fixture repo with a contract and an undeclared route yields a high finding; the same repo with no contract yields medium
- [ ] The metrics dashboard and snapshot code render a v3 snapshot without error and label the version change in trend views (unit test)
- [ ] The scorer's level for a fixture repo with both artifacts is unchanged from v2; without them it is one level lower

**Technical Considerations**: Follow `plugins/shipwright/scripts/readiness-catalogue.ts` (`check(...)`, one owning cron per check, `CRON_DATA_CHECK_IDS` only for checks that read cron-produced data; these two are checkout-based, so they are not in it) and `readiness-detectors.ts` (regex tool lists such as `SECRET_SCANNER`, `DEP_SCAN_CI`).

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/scripts/readiness-catalogue.ts` — new checks, version bump
- `app-vitals/shipwright`: `plugins/shipwright/scripts/readiness-detectors.ts` — two detectors, shared tool list
- `app-vitals/shipwright`: `plugins/shipwright/scripts/readiness-patrol-agreement.integration.test.ts` — extend agreement fixtures
- `app-vitals/shipwright`: `docs/readiness.md` — mirror the catalogue
- `app-vitals/shipwright`: `readiness.content.test.ts` — sync test
- `app-vitals/shipwright`: `metrics/src/dashboard/dashboard-page.ts` — version handling in trends
- `app-vitals/shipwright`: `task-store/src/readiness-summary-service.ts` — `isOldCatalogue` stale marking and trend filtering on version bump

**Testing Strategy**: Layer: unit for detectors, catalogue and dashboard rendering; integration for the patrol-agreement test, which exercises detectors and patrol checks against fixture checkouts.

---

## Technical Constraints

- Generic: no rule, catalog entry, fixture or doc text may name App Vitals code, routes, helpers or customers.
- Same process boundaries as today: scanning writes only PatrolFindings to the task store, never repo files; a missing contract, invalid file or failed artifact read is a skip or finding, never a crash.
- The patrol does not install or run SAST tools; it reads a CI artifact.
- The routing table and rule enum are closed lists: each new rule is added to both skills in the same change.
- Must not break existing consumers: current rules, finding fingerprints and suppression behaviour are unchanged.
- Plugin content tests exist for skills and references; changed prose needs matching test updates.

## Scope

**In Scope**:
- Contract schema, loader and validator
- Missing and incomplete contract findings with a starter proposal
- SARIF-based SAST artifact ingestion and its posture rules
- The class catalog with fix options and precision tiering
- The access-control review (A01) as the first end-to-end class
- Routing, suppression type and task options for the new rules
- Readiness alignment: severity policy, two new security-patrol checks, catalogue v3

**Out of Scope**:
- Detections for other OWASP classes beyond what SAST ingestion maps generically (cryptographic failures, authentication and session handling, fail-open logic, audit-trail checks, supply-chain additions): later sessions, each a small slice on this foundation
- Running or installing a scanner inside the patrol
- Auto-fixing access-control findings
- Rewriting existing `SECURITY.md` reporting sections
- Any repo-specific rule for App Vitals repos
- The alias-aware suppression matching (queued separately as `suppression-alias-match`)

## Priorities & Sequence

Feature 1 first. Features 2, 3 and 4 depend on it and can proceed in parallel. Feature 5 depends on Features 1 and 4. Feature 6 depends on Features 4 and 5, and on the `suppression-alias-match` session. Feature 7 depends on Features 1 to 3 (it needs the rules whose detection the new checks must agree with) and on Feature 4's severity policy.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| 1 Contract schema and loader | unit | Pure parsing and validation over fixture files |
| 2 Missing and incomplete findings | unit | Loader logic plus skill-prose content tests |
| 3 SAST ingestion | unit | SARIF fixtures through a parser; no live CI runs |
| 4 Catalog | unit | Schema and denylist validation over a data file |
| 5 Access-control review | integration | Fixture repos through verification helpers; model review covered by prose content tests |
| 6 Routing and suppression | unit | Suppression matching plus routing-table content tests |
| 7 Readiness alignment | unit and integration | Detectors, catalogue and dashboard rendering; patrol-agreement test over fixture checkouts |

## Resolved Decisions

- **Contract location and shape**: Structured rules live in `.shipwright/security.yml`; `SECURITY.md` stays the human document and its prose is read as free-form context. — Rationale: matches the `.shipwright/suppressions.yml` pattern and keeps structured data machine-checkable. Owners extend with new keys, `custom_rules` and prose.
- **Extension behaviour**: Unknown keys are preserved and passed to the model, never rejected. — Rationale: owners must be able to add project-specific structured content without a schema change.
- **Detection of pattern classes**: The patrol reads the repo's own SAST output from CI (SARIF) and does not run a scanner. — Rationale: consistent with the existing image-scan and dependency-scan artifacts; works with whatever tool the project uses. SARIF as the interchange format is a default and can be revisited.
- **No contract or incomplete contract**: Run the generic checks with best-practice defaults and record a low-severity finding with a starter proposal. — Rationale: never blocks a new repo and produces the file owners need.
- **First release scope**: Foundation plus the access-control class end to end; other classes follow as later small sessions. — Rationale: the class the audit found the most trouble in; proves the contract before the catalog widens.
- **Readiness changes ship with this spec**: Add `security-contract-present` and `sast-scan-ci` at level 3 and bump the catalogue to v3 now. — Rationale: this is a second pass on an experimental patrol, so the ladder should reflect the new checks from the start. Repos without a contract or SAST in CI will drop below level 3 until they adopt them; that is the intended signal.
- **Severity vs readiness**: The missing-contract finding is low; access-control findings are high with a declared contract and medium on defaults only; SAST findings keep the tool's severity and exist only for repos that publish a SARIF artifact. — Rationale: severity feeds `no-critical-security-findings` (L3) and `no-high-security-finding-stale` (L4), so a guess must not fail the ladder. _(Can be revisited once the rules have run for a cycle.)_
- **Ordering with suppression work**: This session's Feature 6 follows `suppression-alias-match`. — Rationale: both change the same skills and the suppression schema.

## Success Criteria

- Running the patrol on a repo with no contract records the missing-contract finding with a starter proposal and the generic checks still complete.
- On a repo with a contract, an unauthenticated route that is neither declared nor covered is reported with the class, evidence and fix options, and the same route listed as public is not.
- A repo that produces a SARIF artifact has its results recorded and mapped to catalog classes; one that does not is flagged.
- A finding queued through `security-fix` includes the proposed options and recommended route.
- The same patrol works on a repository that contains none of App Vitals' code or conventions, verified by a generic fixture repo.
- The readiness catalogue is at v3 with the two new checks, each agreeing with its patrol rule, and `docs/readiness.md` matches the catalogue.
- All new behaviour is covered by the unit, integration and content tests listed above, and the full plugin test suite passes.
