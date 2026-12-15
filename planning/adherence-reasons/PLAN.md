# Plan: adherence-reasons

## Pass 1 — 2026-12-15 — specs 1

Home repo / only target: `app-vitals/shipwright`. Report only: nothing blocks, holds or delays a task, PR or run.

### Technical design

**F1 trustworthy readings** (`admin/src/coding/dev-task-adherence.ts`). Step 9b is proven by `task.ciFixAttempts`, which Step 10 of dev-task PATCHes after the Step 9b CI gate (including `0`), so it is valid proof while the PR is open. The spec's open question is therefore resolved: no "unmeasured until Feature 5" fallback is needed. `pr.commitsCiFix` (set only after merge) stops being the proof. General rule: absent stored proof reads `unmeasured`, never `skipped`. The review posted-comment check scores from task-store review-pass records (`ReviewerOutcome`, `ReviewFinding`) via a fetcher in `task-store-fetchers.ts` wired in `coding-admin-extension.ts`; body-text parts read `unmeasured`; the report makes no GitHub call.

**F2 run id.** Optional `runId` in the gate event JSON (`task-store/src/gate.ts`, `app.ts`); the loop's gate recorder sends the dispatch run id. No migration; old records stay valid.

**F3 lookup + CSV.** Detailed adherence route gains an item-id filter returning per-run rows, oldest first, with uncounted "did nothing" / "exempt" states (separate path, so rates do not move). Metrics service adds a CSV export through the admin client and provider, using existing export conventions and the Quality-tab 404 gate.

**F4 stored reasons.** Read-only mapping from existing stored fields (verification skip category, gate `missing`/`reason`, run skip reason, blocked reason and block-episode code) to reason entries with a `source`; otherwise "not recorded". Run-to-gate matching uses `runId`, falling back to item + time.

**F5 kept outputs.** Three optional task fields (docs-refresher skip reason, spec-compliance per criterion, CI gate result) travel on the existing Step 10 hand-off; the loop saves the scrubbed, capped closing message as an event with the run id. Failures are logged and swallowed.

**F6 stated reasons.** The three commands ask the run to end with one tagged line per missed required step; the loop parses it (not the platform marker parser) into a separate `statedReasons` gate field, or onto the closing-message event for patch. Always labelled "self-reported"; never changes the gate outcome.

### Task table

| Task | Title | Depends on | Blocks | HITL |
|------|-------|-----------|--------|------|
| adherence-reasons-1.1 | fix: judge CI gate step 9b from stored ciFixAttempts | — | 3.1 | |
| adherence-reasons-1.2 | fix: score review posted-comment check from task-store records | — | — | |
| adherence-reasons-2.1 | feat: accept runId on task and PR gate routes | — | 2.2, 3.1, 6.1 | |
| adherence-reasons-2.2 | feat: loop sends the dispatch run id on gate records | 2.1 | 5.3 | |
| adherence-reasons-3.1 | feat: per-item run rows on the detailed adherence route | 2.1, 1.1 | 3.2, 4.1, 5.4 | |
| adherence-reasons-3.2 | feat: metrics CSV export of per-run skipped steps | 3.1 | 6.4 | |
| adherence-reasons-4.1 | feat: attach stored reasons to skipped steps in the lookup | 3.1 | 5.1 | |
| adherence-reasons-5.1 | feat: task store accepts three dev-task hand-off fields | 4.1 | 5.2, 5.3 | |
| adherence-reasons-5.2 | feat: dev-task hand-off carries the three result fields | 5.1 | 5.4 | |
| adherence-reasons-5.3 | feat: loop saves the closing message of each run | 5.1, 2.2 | 5.4, 6.1, 6.2 | |
| adherence-reasons-5.4 | feat: lookup returns hand-off fields and closing message | 5.2, 5.3, 3.1 | 6.4 | |
| adherence-reasons-6.1 | feat: gate record accepts a stated reason | 5.3, 2.1 | 6.2 | |
| adherence-reasons-6.2 | feat: loop parses stated-reason lines onto the gate record | 6.1, 5.3 | 6.3, 6.4 | |
| adherence-reasons-6.3 | feat: add stated-reason instruction to dev-task, review and patch | 6.2 | — | |
| adherence-reasons-6.4 | feat: lookup and CSV return stated reasons as self-reported | 6.2, 3.2, 5.4 | — | |

### Dependency map

```
[START]
  ├─ 1.1 ─────────────┐
  ├─ 1.2 (standalone) │
  └─ 2.1 ─┬─ 2.2      │
          └───────────┴─ 3.1 ─┬─ 3.2 ─────────────────────────┐
                              └─ 4.1 ─ 5.1 ─┬─ 5.2 ─┐          │
                                            └─ 5.3 (also 2.2)  │
                                                 ├─ 5.4 (5.2, 5.3, 3.1) ─┐
                                                 └─ 6.1 (also 2.1) ─ 6.2 ─┬─ 6.3
                                                                          └─ 6.4 (6.2, 3.2, 5.4)
```

Tasks sharing no edge still run one at a time only when on the same branch; every task here has its own branch, so there are no bundles.

### Breaking Change Safety

All tasks are additive (optional fields, new route parameter, new export, nullable columns). The only removal is the unused `getPostedReview` fetcher path in 1.2, which has no production caller. Safe to deploy standalone: yes for every task. 5.1 adds the only migration; check `task-store/prisma/migrations` for the next free number first.

Note: the gate code already has an `enforce` mode; this work leaves modes untouched.

### Spec-level carry-through

- Success Criteria are covered by 3.1/3.2 (lookup + CSV), 1.1/1.2 (correct readings), 4.1/6.4 (reasons).
- Priorities & Sequence is enforced by edges: 3.x after 2.1, 4.1 after 3.1, 5.1 after 4.1, 6.1 after 5.3.
- Not carried: "step reads 'unmeasured' until the Feature 5 field exists" for 9b: resolved, `ciFixAttempts` is written after the CI gate.

### Decision log

None under interactive mode; design approved by the requester.
