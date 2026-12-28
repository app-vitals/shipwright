# Plan: roadmap-first-planning

## Pass 1

### Problem

Some work is too big to plan in one pass, and some users find the detailed `/prd`
questions too heavy up front. Several sessions already keep a hand-written
`planning/{session}/ROADMAP.md`, but neither `prd` nor `plan-session` knows about it.

### Design

`ROADMAP.md` holds the whole route at a high level and is expected to change:

- goal, decisions already made, out of scope
- every phase: scope, repos, order, dependencies, status
- for each phase, how it lands safely: what is live afterwards, what could break,
  whether it can ship on its own
- open questions, each marked with the phase that needs the answer

`prd` offers "full spec" (today's flow, unchanged) or "roadmap first", and suggests the
roadmap when the idea looks big. Roadmap mode proposes all phases and settles them with
the user, asking only about goal, decisions and order.

`plan-session` plans one phase per pass. It writes that phase's short spec (phase 1
included), so roadmap users do not go through the detailed `prd` questions. It still
asks clarifying questions when the phase needs them. It rechecks the roadmap against
`main`, updates phase status and proposes changes to later phases; a change in scope or
order needs the user's approval. When a plan without a roadmap passes about 15 tasks,
it suggests splitting into phases; the user can decline.

`--autonomous` runs and configured methodology dispatch are unchanged.

`ROADMAP.md` is a planning file, not a registered spec document.

### Tasks

| Task | Depends on | HITL |
|---|---|---|
| roadmap-first-planning-1.1 | - | |
| roadmap-first-planning-1.2 | 1.1 | |

```
[START]
  └─ 1.1 prd: roadmap-first mode and roadmap format
        └─ 1.2 plan-session: one phase per pass
```

### Breaking Change Safety

Safe to deploy standalone: yes for both. Opt-in; sessions without a roadmap behave as
before. After 1.1 alone, a roadmap phase is planned by describing it to `plan-session`,
which is how it works today.
