# Plan: plan-session-verify-sufficiency-claims

## Pass 1 — 2026-12-09 — no spec (verbal; origin: pass 2 of security-audit-phase7a-token-scope-metrics)

### Why

Planning for `security-audit-phase7a-token-scope-metrics` asserted that a `platform.read` key was enough for the task store and the metrics service. Task 2.4 (docs) blocked because it was not: the metrics client calls two routes whose handlers check `isAdmin` strictly. Two process failures caused it: (1) the platform call table was written from memory, so two calls the client really makes were never listed; (2) nothing required the claim "X is sufficient" to be checked against the real handler gate, and route descriptions and docs, which lag the code, were trusted instead.

### Design

- **Step 2 of `plan-session.md`:** add a "Call-set enumeration for sufficiency claims" scan. When the spec or a task asserts that a narrower credential, scope or permission is enough, or that a caller or route can be removed, enumerate the call set by grepping the consumer's client code for every path it requests, cite `file:line`, and check each call against the handler's actual gate (and any allowlist the middleware uses), never against route descriptions or docs. The enumeration table goes into the plan.
- **Step 5 of `plan-session.md`:** a task whose output asserts sufficiency, equivalence or safe removal must carry an acceptance criterion naming the verification (each enumerated call checked against its gate, evidence recorded in the PR), and any docs task making the claim depends on the task that widens or verifies it.
- **Methodology contract** (`references/methodology-contracts/plan-session.md`): the same rule, so a configured plan-session subagent follows it. No output schema change; Schema Validation is unchanged.
- **Tests:** content tests in `plan-session.content.test.ts` and the contract's content test assert the rule text.

### Tasks

| Task | Repo | Title | Depends on |
|---|---|---|---|
| 1.1 | shipwright | feat: require an enumerated, verified call set for sufficiency claims in plan-session | none |
| 1.2 | shipwright | feat: mirror the sufficiency-claim rule in the plan-session methodology contract | 1.1 |

```
[START]
  └─ 1.1
        └─ 1.2
```

Breaking change safety: prompt text only, no output schema change. Safe to deploy standalone: yes for both.

HITL scan: no task requires human steps.

Not carried: a `principles.md` entry for `/review` (decided out of scope for now).
