# Roadmap Format

The format of `planning/{session}/ROADMAP.md`, shared by the skills that write or read it.

A roadmap holds the whole route of a session at a high level, and is expected to change as phases land. It is a planning file, not a registered spec document: it has no spec number, no task breakdown and no acceptance criteria — that detail belongs to each phase when it is planned. Never write the owner (or any email) into it.

---

```markdown
<!-- shipwright: session={session} repos={org/repo,org/other} -->
# {Name} — Roadmap

**Date**: {YYYY-MM-DD, last updated}
**Session**: {session}
**Repos**: {org/repo, org/other}

## Goal

{What is true when the whole route is done, and why it matters. 2-4 sentences.}

## Decisions

- **{topic}**: {decision} — Rationale: {why}

## Out of Scope

- {What no phase does}

## Phases

| Order | Phase | Repos | Depends on | Status |
|-------|-------|-------|------------|--------|
| 1 | Phase 1: {name} | {org/repo} | none | not planned |
| 2 | Phase 2: {name} | {org/repo, org/other} | Phase 1 | not planned |

### Phase 1: {name}

**Scope**: {What this phase delivers, in a few lines.}

**Lands safely**:
- Live afterwards: {what users or the system have once it has merged and deployed}
- Could break: {what is at risk, and how that would show}
- Ships on its own: {yes, or no — what it has to ship with or wait for}

## Open Questions

- **Phase {N}**: {question}
```

---

## Rules

- **Every phase** appears in the table and has its own `### Phase N` section. The table holds order, repos, dependencies and status; the section holds scope and how the phase lands safely. Do not repeat one in the other.
- **Status** is `not planned`, `planned`, `done` or `dropped`. A phase is `planned` once its tasks are queued and `done` once they are on the default branch.
- **Phase numbers are permanent.** Reordering changes the Order column, not the numbers; a new phase takes the next unused number; a phase that is no longer wanted is marked `dropped`, not deleted.
- **Decisions** are the ones already made: planning a phase does not reopen them.
- **Open questions** each name the earliest phase that needs the answer. Once answered, move the answer to Decisions.
- A section with nothing to list says `none`.
