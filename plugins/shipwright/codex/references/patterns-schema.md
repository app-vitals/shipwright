# Patterns Schema

Shared reference for pattern files: structured config that declares a rule a repo enforces
(`enforce`) or a canonical implementation to copy (`exemplar`). Loader:
`scripts/patterns.ts` (`loadPatterns`).

**Format decision:** structured config is `.yml` or `.json`; markdown is for prose. A pattern is
therefore plain YAML fields. Prose appears only inside string fields (`description`). There is no
markdown frontmatter convention.

## Locations

- Plugin defaults: ids namespaced `shipwright/<id>`, shipped as opinionated, overridable examples in `references/patterns/*.yml` (pass that directory as `--defaults`). Each carries `applies_when` so it is inert on a repo without that layout. Shipped: `layering`, `authz-in-service`, `client-factory`, `no-client-side-filtering`, `required-scope-argument`, `config-format`. Override with `extends` or disable with a reason.
- Repo patterns: `.shipwright/patterns/*.yml`, one pattern per file, un-namespaced ids.
- Baselines: `.shipwright/patterns/baselines/<id>.json`, using the full id, so a default lands at `baselines/shipwright/<id>.json` and never shares a file with a same-named repo pattern.

## Fields

| Field | Required | Type | Notes |
|---|---|---|---|
| `id` | yes | string | Lowercase letters, digits, dashes. Defaults use `shipwright/<id>`; repo ids must not use a namespace. |
| `kind` | yes* | `enforce` \| `exemplar` | |
| `description` | yes* | string | The only prose field. |
| `canonical_home` | no | string | Path or module where the rule's single implementation lives. |
| `detector` | yes* | mapping | `type` (required) plus detector-specific options, passed through untouched. |
| `paths` | yes* | list of globs | Files the pattern applies to. |
| `applies_when` | no | list of globs | Guard: when no file in the repo matches any glob the pattern is inert, skipped and reported under `notApplicable` (not a violation, not a failure). Every plugin default sets it. |
| `severity` | no | `low` \| `medium` \| `high` \| `critical` | Default `medium`. |
| `route` | no | `auto` \| `review` \| `hitl` | Fix route. Default `review`. |
| `principle` | no | string | Id of an entry in the principles this pattern implements. |
| `baseline` | no | string | Default `.shipwright/patterns/baselines/<id>.json` (full id, namespace included). |
| `extends` | no | `shipwright/<id>` | Start from a default and tighten it (see below). |
| `disabled` | no | string | Reason. Turns the file into a disable of a default id. |

\* Required unless the file uses `extends` or `disabled`.

## Merge rules

- The merged set is: plugin defaults, minus disabled and extended defaults, plus repo patterns.
- `extends: shipwright/<id>`: the repo pattern takes the default's fields, replaces any field it
  sets, and merges `detector` one level deep. It replaces the default (the default no longer runs).
- Disable a default with a file whose `id` is the default id and `disabled: <reason>`; no other
  fields are allowed. A blank reason, or an id with no such default, is an error.

## Validation

Every error names the file and the field (`<file>: <field>: <message>`), and the loader reports all
of them at once. Unknown fields, bad enums, malformed YAML, duplicate ids and unknown `extends` or
disable targets are rejected.

## Example

```yaml
id: strict-sql
extends: shipwright/no-raw-sql
severity: critical
paths: ["src/**", "scripts/**"]
```

## Detectors

Built-in detectors live in `scripts/pattern-detectors.ts`. A violation carries `file`, `line`,
`snippet` and the pattern id, ordered by file, line, snippet. Baselines match on file plus snippet,
never the line number. In JS/TS files (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.mts`, `.cts`)
comments are blanked before text matching, so prose cannot trip or hide a violation. Other files are
matched as raw text, so a `forbidden-pattern` hit in a shell, YAML or Markdown comment still counts.

| `detector.type` | Options | Violation |
|---|---|---|
| `import-boundary` | `from`: glob or list of globs matched against the import specifier and the specifier resolved against the importing file; `allow_type_imports: true` ignores `import type` | An import, re-export, dynamic `import()` or `require()` of a matching module in a file under `paths` |
| `forbidden-pattern` | `pattern`: regex source; `flags`: optional regex flags | A match in the text of a file under `paths`, comment-stripped for JS/TS (one violation per line) |
| `forbidden-path` | none | A file matching `paths` exists (snippet is the path) |

## Structural detectors

Source-text detectors in `scripts/pattern-structural-detectors.ts`; no language server needed.
Comments and string contents are ignored.

| `detector.type` | Options | Flags |
|---|---|---|
| `single-home` | `symbol` or `shape` (a regex source; exactly one), `home` (glob or list; defaults to `canonical_home`) | A declaration (`function`, `class`, `interface`, `enum`, `type`, `const`/`let`/`var`) of the symbol, or a match of the shape, in a file under `paths` outside the home. Imports and re-exports are not definitions. |
| `required-parameter` | `function` (name glob or list), `parameter` (name), `require_present` (optional, default false) | A matching function, method or arrow function whose `parameter` is optional (`?`), defaulted (`=`) or typed with `\| undefined` / `\| null`. With `require_present`, also a function that lacks the parameter. |

## Baselines

A baseline (`baseline` path) lists the known violations of one pattern as JSON, matched by file
plus snippet, never by line number:

```json
{ "version": 1, "entries": [{ "file": "src/a.ts", "snippet": "db.$queryRaw(sql)" }] }
```

Entries are sorted by file then snippet. A run reports each violation as **new** (not in the
baseline: fail), **known** (baselined: pass) or **stale** (a baseline entry with no matching
violation: fail until removed). Baselines only shrink: `--update-baseline` removes stale entries and
never adds one; the separate `--init-baseline` creates a baseline for each enforced pattern that has none and skips
patterns already baselined (reported as `init.created` / `init.skipped`). Logic: `scripts/baselines.ts`.

## CLI

`bun scripts/pattern-check.ts [--repo <dir>] [--defaults <dir>] [--metrics] [--update-baseline] [--init-baseline]`
runs every enabled `enforce` pattern (exemplars are skipped) and prints one JSON document:
`patternsDeclared` (0 with an empty `patterns` list when none are declared), per-pattern
`new` / `known` / `stale` / `counts`, `totals` and `disabled`. `--metrics` adds a `metrics` key with
per-pattern baseline sizes (known + stale entries in the baseline file) and totals.
Exit codes: `0` no new or stale violations, `1` any pattern has new or stale, `2` usage or pattern
load error (stdout is `{error, errors}`). Header of `scripts/pattern-check.ts` has the full shape.
