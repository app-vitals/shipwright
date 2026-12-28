# Customizing Principles

Shipwright ships a default principles file (`references/principles.yml`, relative to the
plugin root). You can customize it per project without modifying the plugin.

> **Canonical reference:** see `references/principles-pattern.md` (relative to the plugin
> root) for the full, skill-agnostic description of this pattern — schema, override
> semantics, and init flow — shared with `security-scan`. This page covers
> `entropy-scan`-specific customization recipes.

---

## Override path

Create a file at:

```
.shipwright/principles.yml
```

**Priority order** (highest to lowest):
1. `.shipwright/principles.yml` — project-local, merged **by id** over the plugin default
2. `.claude/shipwright/principles.md` — deprecated; used in its entirety (no merge), prints a deprecation notice
3. `<plugin-dir>/references/principles.yml` — plugin defaults

Only entries containing a detection (`detection:` in YAML, `**Detection:**` in the deprecated markdown) are
entropy-scannable — everything else is judgment-only (read by `review`/`plan-session`/`dev-task`,
never mechanically scanned). See `references/schema.md` for the full field reference.

A principle named by an applicable pattern's `principle` field is not scanned from its `detection`
either: the pattern runner reports it. To change what is checked there, override or disable the
pattern in `.shipwright/patterns/` (`references/patterns-schema.md`).

---

## Common customizations

### Disable an entry you don't need

```yaml
principles:
  - id: stale_todo
    disabled: tracked in the issue tracker instead   # reason is required
```

Everything not listed is inherited from the plugin default.

### Change severity

```yaml
principles:
  - id: missing_test_file
    severity: medium   # downgraded from high; other fields are inherited
```

### Add a project-specific entry

```yaml
principles:
  - id: no_console_log_in_prod
    domain: architecture
    severity: medium
    statement: console.log calls in non-test source files (use the logger module instead).
    detection: >-
      Search all .ts files under src/ (excluding *.test.ts) for console.log(), console.warn(),
      console.error() calls. Report: file, line number, call text. All logging should go
      through lib/logger.ts.
    pr_worthy: true
    hitl: never
```

### Adjust the TODO age threshold

There is no per-project config field for this — override the `stale_todo` entry's `detection:` in
`.shipwright/principles.yml` to reference a different threshold (default 90 days) if your project needs one.

---

## When to use local config vs. plugin defaults

**Use local config when:**
- Your project has language-specific patterns (Python, Go, etc.)
- You want stricter enforcement on specific domains
- A default entry generates too much noise for your codebase
- You have project-specific conventions (e.g., a required license header)

**Use plugin defaults when:**
- You're onboarding a new project and want a starting point
- The defaults match your team's norms

---

## Initializing local config

Run `/entropy-scan --init` to write a starter
`.shipwright/principles.yml`.

Then add overrides, disables and new entries to match your project's norms.
