# Plan: coding-specialty-templates

## Pass 1

### Problem

Coding agents never receive the coding templates in `agent/workspace/`. The runtime
looks for `agent-types/coding/templates`, which the agent image does not have, logs a
warning and falls back to the `specialist` templates. `SPECIALTY.md` is rewritten on
every boot, so coding agents hold the empty placeholder instead of the Shipwright
workflow instructions.

### Design

1. `agent/Dockerfile`: also copy `agent/workspace` to `agent-types/coding/templates`,
   where the runtime already looks. No runtime change is needed.
2. Add the `<untrusted>` content paragraph to the coding `CLAUDE.md.template`. Coding
   agents get it today only through the fallback, so switching templates would drop it.
3. Replace the `/shipwright:dev-loop` mention in the coding `SPECIALTY.md.template`
   with the `shipwright-loop` cron.

`VOICE.md` and `requirements.txt` still come from the built-in templates, because the
runtime falls back per file for optional ones.

Existing workspaces: only `SPECIALTY.md` is rewritten. It takes effect where
`CLAUDE.md` includes `@SPECIALTY.md`. A `CLAUDE.md` carrying its own copy of the
Shipwright section will then duplicate it and should drop that copy.

Rejected: setting `SHIPWRIGHT_SPECIALTIES_DIR`, which would also move the lookup for
every other type.

### Tasks

| Task | Depends on | HITL |
|---|---|---|
| coding-specialty-templates-1.1 | - | |

```
[START]
  └─ 1.1 ship coding templates where the runtime looks
```

### Breaking Change Safety

Safe to deploy standalone: yes. Additive; seeded-once files are not overwritten.
