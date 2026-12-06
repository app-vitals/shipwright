# Plan: bump-ownership

## Pass 1

### Problem
The shipwright bump to `@app-vitals/agent-*` 1.139.0 failed CI because the agent package renamed three platform help anchors and added four, and shipwright's glossary page must carry a heading for every anchor (existence check). Nothing flagged the change as breaking in the agent repo, so no paired shipwright task existed, and a hand patch landed on the bump branch.

### Principle
The agent repo declares what could break a downstream consumer and never names the consumers. A breaking change is flagged in the agent repo, and a paired task in the consumer repo does the bump and the adaptation in one PR. The shipwright check then stays green on that PR instead of blocking an unplanned bump.

### Findings
- The breaking-change gate already classifies the exported TypeScript surface of `lib`, `runtime` and `admin/src` (agent#498), and `.shipwright/contract.json` lists those paths. `HELP_CATALOGUE` in `admin/src/admin-ui-help-catalogue.ts` is `as const`, so its anchor strings are literal types and a rename or removal should already be flagged.
- An added catalogue entry is a non-breaking type addition, so it is not flagged, yet shipwright needs a glossary heading for it. The four anchors added in 1.139.0 failed the bump this way.
- The bump workflow defers behind an open consumer task on the bump branch by design; the wedge came from a patch commit on that branch, not from the guard.

### Design
One rule in `scripts/check-breaking-change.ts`: any anchor added to `HELP_CATALOGUE` (compared against the merge base) applies the existing pairing rule. Renames and removals are expected to be flagged by the exported-TS classifier already; a test confirms it. Output stays counts-only.

### Tasks
| Task | Depends on | HITL |
|---|---|---|
| bump-ownership-1.1 | — | |

Safe to deploy standalone: yes (CI gate only).

### Follow-ups (not in this plan)
- Move the platform glossary content into the agent package so shipwright renders it, removing the two sources of truth.
- Patch phase should not hand-patch a bump PR once a paired consumer task exists.

### Decision Log
- Contract pairing for this task: none needed, it changes the gate script, not a contract path.
- Enum, exported glossary function, aliases and a published-anchors test were considered and dropped as over-engineered.

## Pass 2 — 2026-12-05 — specs none (planned from an investigation)

### Problem
After agent#498 added a classifier for the exported TypeScript surface, a purely additive OpenAPI change fails the breaking-change gate. Agent#489 adds MCP server paths and schemas; the gate reports it as breaking and demands two consumer tasks, so the PR is stuck.

### Findings (reproduced locally on #489's head against its merge base)
- The exported-TS classifier returns `breaking` with exactly one finding: `components.schemas`, "Type changed", in `lib/admin-types.ts`.
- That file is generated from `admin/openapi.platform.json` (openapi-typescript). Adding schemas to the OpenAPI spec adds members to one object-typed property, which break-check reports as a changed type, so every additive API change would be flagged.
- The OpenAPI classifier (oasdiff, agent#483) already judges the same change correctly, and agent#483 deliberately kept `lib/admin-types.ts` out of the contract paths for that reason (the workflow test asserts it). Agent#498 listed the whole `lib` directory, which brought the file back under a classifier that cannot tell an addition from a change.
- `lib/admin-types.ts` is the only generated file under `lib`, `runtime` and `admin/src`. It is a subpath export (`./admin-types`) of the lib package.
- Experiment: treating the `./admin-types` subpath as excluded in `planSubpaths` made the same run return `clean`. Excluded subpaths still go through `removesOrRetargetsExport`, so removing or retargeting the export is still breaking.

### Design
Exclude the generated `./admin-types` subpath from the exported-TS snapshot, using the existing excluded-subpath mechanism (with its own reason string), and ignore `lib/admin-types.ts` as an exported-surface input so a regeneration does not trigger the classifier on its own. Its content stays covered by the oasdiff classifier through `admin/openapi.platform.json` and by the CI drift gate that regenerates the file.

### Tasks
| Task | Depends on | HITL |
|---|---|---|
| bump-ownership-2.1 | — | |

Safe to deploy standalone: yes (CI gate only).

### Decision Log
- Fix in the classifier inputs, not in break-check or the contract list: the contract list stays at directory level, and the exclusion is explicit and reasoned.
- No dependency on bump-ownership-1.1: it is merged.

## Pass 3 — 2026-12-05 — no registered spec (named option types convention)

### Problem
The exported-TypeScript classifier compares an inline parameter object type as one unit, so adding an optional member to an exported function's options is reported as a breaking change and demands consumer pairing (seen on agent#503). Experiment on a throwaway branch with the real classifier: inline options plus a new optional member is breaking; the same members as a named interface plus a new optional member is clean; converting inline to named with identical members is breaking once.

### Design
Make named option types the convention, enforced by Biome, and pay the one-time conversion cost in a single paired sweep.
1. A Biome GritQL plugin flags an inline object type on a parameter of an exported function (tests, fixtures and test-support excluded), at warning level so the roughly 200 existing sites do not fail CI.
2. One sweep PR converts every exported inline option type in lib, runtime and admin/src to a named interface and flips the rule to error. The conversion is flagged breaking once (identical members, type text changes), so the sweep is paired once with bump-only consumer tasks per downstream repo.
3. The sweep depends on the in-flight tasks that still change option bags (multi-github-apps-1.11, mcp-proxy-1.2) to avoid merge conflicts.

### Tasks

| Task | Title | Repo | Depends on | Complexity | Model |
|------|-------|------|------------|-----------|-------|
| 3.1 | feat(ci): add a Biome rule requiring named option types on exported functions | app-vitals/agent | — | 2 | haiku |
| 3.2 | refactor: use named option types for exported functions and make the Biome rule an error | app-vitals/agent | 3.1, multi-github-apps-1.11, mcp-proxy-1.2 | 4 | sonnet |
| 3.3 | chore: bump agent base tag for named option types | app-vitals/specialists | 3.2@released | 1 | haiku |
| 3.4 | chore: bump agent packages for named option types | app-vitals/shipwright | 3.2@released | 2 | haiku |

### Breaking Change Safety
3.2 changes inline types to named types with identical members; consumers compile unchanged. The classifier flags it once, which the paired 3.3/3.4 satisfy. Safe to deploy standalone: yes for 3.1 (lint only), yes for 3.2 (no shape change).

### Dependency Map

```
3.1 ── 3.2 ──@released──┬─ 3.3 (specialists, chore/agent-base-tag)
                        └─ 3.4 (shipwright, chore/platform-release)
multi-github-apps-1.11 ─┤
mcp-proxy-1.2 ──────────┘ (into 3.2)
```

### Decision Log
- Biome rule over a classifier post-filter: fixes the shape of the code so the classifier works as designed instead of reimplementing a type diff over its text output.
- Warning first, error in the sweep: the roughly 200 existing sites would otherwise fail CI on landing.
- One sweep PR so the one-time breaking flag is paired once.
- `@released` gate kept: tasks in app-vitals/agent reach `released`.

## Pass 4 — 2026-12-06 — no registered spec (exported Zod schema constants)

### Problem
Adding a field to an exported Zod schema constant is reported as a breaking change by the exported-TypeScript classifier, because the inferred ZodObject type text changes. Seen on agent#510 (two nullable columns and the matching fields on the MCP server schemas): three schema constants flagged, the OpenAPI and Prisma classifiers clean. The named-options convention does not help, since these are constants, not option bags.

### Experiment
On a throwaway branch with the real classifier, eight scenarios (add optional field, add required request field, remove field, remove schema export, rename schema, change schema kind, remove a non-schema export, change a function signature), each run with and without break-check's `acknowledgedChanges` set to `@app-vitals/agent-admin#*Schema`. Without it all eight are breaking. With it the six schema scenarios are clean and the two controls stay breaking. The acknowledgment is name based and unconditional, so it also hides schema export removal, rename and kind change. A name-only comparison of exported `*Schema` constants between the merge base and head correctly flags removal and rename and nothing else.

### Design
1. Add the acknowledgment for `*Schema` to the break-check config the script generates, scoped per package.
2. Add a name guard: any exported `*Schema` constant present at the merge base and absent at head applies the pairing rule. Plain name matching, no type parsing; the name listing is an injected dependency so it is unit-testable.
3. Accepted gap, documented: a field removal or kind change on a schema that is not wired into the OpenAPI spec is not flagged (oasdiff covers schemas that are).

### Tasks

| Task | Title | Repo | Depends on | Complexity | Model |
|------|-------|------|------------|-----------|-------|
| 4.1 | fix(ci): stop flagging Zod schema constant type changes in the exported-TS classifier | app-vitals/agent | — | 3 | sonnet |

Safe to deploy standalone: yes (CI gate only).

### Decision Log
- Acknowledgment plus name guard over a text filter: uses the tool's own setting, fewer lines, nothing parsed from report text.
- Over pairing every schema change: schemas change often and each pairing holds the bump branches in both consumer repos.
- Rule: if a fourth noisy classifier class appears, stop adding exceptions and reconsider scope (classify only the subpaths consumers import) with real import data first.
