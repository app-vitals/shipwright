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
