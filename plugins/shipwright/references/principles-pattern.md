# The Principles-File Pattern

This is the canonical, skill-agnostic description of Shipwright's principles-file
customization pattern: the markdown schema principles entries follow, the
default/override semantics that let a project customize them without touching the
plugin, and the `--init` flow that seeds a project's override file. Any
principles-consuming skill's own docs should cite this file rather than
re-describing the pattern inline.

## Consumers today

| Consumer(s) | Override file | What it's used for |
|---|---|---|
| `entropy-scan`/`entropy-fix`, `review`, `plan-session`, `dev-task` | `.shipwright/principles.yml` (legacy `.claude/shipwright/principles.md`) | architecture/testing/security-domain judgment + entropy-scannable detection rules |
| `security-scan` | `.shipwright/security-principles.yml` (legacy `.claude/shipwright/security-principles.md`) | project-specific security-check customization |

Both inherit the same plugin default: `references/principles.md` (relative to the plugin root) — the single
shared source-of-truth content file. Different consumers keep separate override
*paths* so a project can customize entropy-scan's judgment/detection entries
independently of security-scan's checks; the override *format* (below) is identical
for both.

---

## Schema

Each principle is one `###` entry with a fixed field order:

```
### `<id>`

**Domain:** <architecture | testing | security | dead_code | todo_debt | docs>
**Severity:** <low | medium | high>

<statement prose — what to do and why>

**Detection:** <instruction for a scanning agent>
**PR-worthy:** <true | false>
**HITL:** <always | never | per-finding>
```

- **`id`** — unique `snake_case` identifier, given as the `###` heading text in
  backticks (e.g. `` ### `dead_exports` ``). Must be unique across the file.
- **`**Domain:**`** (required) — machine-authoritative grouping. The `##` headings
  in a principles file are a presentation grouping for human readers only; a
  consumer keys off each entry's own `**Domain:**` field, not the heading it's
  nested under.
- **`**Severity:**`** (required) — `high` (correctness/security risk, fix before
  next release), `medium` (compounding tech debt, fix this cycle), or `low`
  (cosmetic, fix when convenient).
- **Statement prose** (required) — human-readable description of what the entry
  covers and why, written immediately after `**Severity:**`. Read directly by
  judgment-only consumers (e.g. `review`, `plan-session`, `dev-task`).
- **`**Detection:**`** (present only on scannable entries) — natural-language
  instruction for a scanning agent: specific enough to execute without guessing,
  naming exact patterns/paths/constructs to look for and what to report. Omitting
  this field marks the entry judgment-only — read by consumers for context, never
  mechanically scanned.
- **`**PR-worthy:**`** (present only alongside `**Detection:**`) — whether a fix
  skill should queue a task-store task for findings from this entry. `false` when
  the fix needs human judgment, is high-risk, or the entry is informational only.
- **`**HITL:**`** (present only alongside `**Detection:**`, on `**PR-worthy:** true`
  entries) — the authoritative routing source for a fix skill: `always` (every
  finding routes to human review), `never` (routes to an autonomous fix), or
  `per-finding` (decided per finding at fix time).

**Removing an entry:** in the markdown format (plugin default, legacy override) omit the entry.
In `.shipwright/*.yml` disable it by id with a reason (see Resolution).

---

## Override semantics

### Resolution

Precedence, highest first (loader: `scripts/principles.ts`, `loadPrinciples` / `resolveConfig`):

1. **`.shipwright/<name>.yml`** in the repo. Merged **by id** over the plugin default:
   an entry with an existing id overrides those fields and inherits the rest, an entry with a
   new id adds a principle, and an entry with only `id` and `disabled: <reason>` disables that
   principle. Principles not listed are inherited unchanged.
2. **`.claude/shipwright/<name>.md`** (legacy, deprecated). Used in its entirety, no merge, as
   before. Print: "Deprecated: `.claude/shipwright/<name>.md` is read as a fallback. Move it to
   `.shipwright/<name>.yml`." When both exist the new file wins and the legacy file is ignored
   (print a notice to delete it).
3. **`<plugin-dir>/references/principles.md`** — the plugin default (still markdown; it is
   normalised to the same model: id, domain, severity, statement, optional detection,
   pr_worthy, hitl).

`<name>` is `principles` for `entropy-scan`/`entropy-fix`/`review`/`plan-session`/`dev-task`,
`security-principles` for `security-scan`. `.shipwright/test-readiness-decisions.yml` follows the
same new-then-legacy precedence (legacy `.claude/shipwright/test-readiness-decisions.md`) with no
plugin default. Agents can write `.shipwright/` but not the host config directory, which is why the repo-side
location moved.

#### YAML shape

```yaml
principles:
  - id: dead_exports
    severity: low            # override one field, inherit the rest
  - id: stale_todo
    disabled: tracked in the issue tracker instead   # reason is required
  - id: no_console_log_in_prod                        # new id: domain, severity, statement required
    domain: architecture
    severity: medium
    statement: Use lib/logger.ts, not console.log.
    detection: Search src/ for console.log calls outside tests.
    pr_worthy: true
    hitl: never
```

Fields: `id`, `disabled`, `domain`, `severity`, `statement`, `detection`, `pr_worthy`, `hitl`
(values as in Schema above). Unknown fields, duplicate ids, and disabling an unknown id are errors
that name the file and field.

#### Loader CLI

Consumers run the loader rather than re-implementing the merge:

```bash
bun "${CLAUDE_PLUGIN_ROOT}/scripts/principles.ts" [--name <name>] [--default <path>] [--legacy-dir <dir>] <repo-root>
```

It prints JSON `{ source, path, notices, principles, disabled }` (`source` is `shipwright`, `legacy`,
`default` or `none`; `notices` holds the `Deprecated:` lines to print). `--name` defaults to
`principles`; `--default` to the plugin's `references/principles.md`. `--legacy-dir` names the
legacy directory (repo-relative); consumers always pass `--legacy-dir ".claude/shipwright"`.
A bare `principles:` with only comments (the `--init` seed) is an empty override list. Invalid config
exits 1 with the errors (each naming the file and field) on stderr.

#### Decisions YAML shape

`.shipwright/test-readiness-decisions.yml` is not a principles file; it holds a `decisions:` list
(the decisions-registry entry schema, `references/decisions-registry.md`):

```yaml
decisions:
  - name: html-escape indirect e2e coverage     # short name, required
    item: site/src/lib/html-escape.ts flagged as needing a unit test   # required
    decision: Accept indirect e2e coverage       # required
    rationale: site/ has no unit-test convention # optional
    revisit: A 4th call site is added            # optional
```

Load it with `bun "${CLAUDE_PLUGIN_ROOT}/scripts/principles.ts" --decisions --legacy-dir ".claude/shipwright" <repo-root>`, which prints
`{ source, path, notices, decisions, skipped }` for the new file or the legacy markdown alike. An
entry missing `name`, `item` or `decision` is skipped and named in `skipped` rather than failing the
load; a file that is not YAML or has no `decisions:` list exits 1.

---

## Init flow

Every principles-consuming skill that supports a `--init` flag follows the same
three-step shape:

1. **Check for an existing override.** If the skill's own override path (new or legacy)
   already exists in the project root, print a message telling the user config already
   exists and to edit it directly — never overwrite a project's customized file —
   then stop.
2. **Seed.** If neither `.shipwright/<name>.yml` nor the legacy file exists, create
   `.shipwright/` (if needed) and write `.shipwright/<name>.yml` with an empty
   `principles:` list and a comment showing the override/disable shape. Never write under
   `.claude/shipwright` (agents cannot write there).
3. **Confirm and stop.** Print a message confirming the file was created and
   pointing at how to edit it and re-run the skill. `--init` never runs the scan
   itself in the same invocation.

---

## Adding a new principles-consuming skill

1. Pick an override name under `.shipwright/` (`<name>.yml`) — reuse
   `principles.md` to share the existing architecture/testing/security judgment
   entries with `entropy-scan`/`dev-task`/`plan-session`/`review`, or pick a
   distinct name (as `security-scan` does with `security-principles.md`) when the
   new skill's customization needs diverge from those consumers'.
2. Implement the three-step `--init` flow above.
3. Implement a load step per Resolution above by running the loader CLI, and treat a missing default as the
   "nothing configured yet" case.
4. Cite this document as the canonical description of the pattern in the new
   skill's own docs, rather than re-describing the schema/override/init
   mechanics inline.
