# Patterns Schema

Shared reference for pattern files: structured config that declares a rule a repo enforces
(`enforce`) or a canonical implementation to copy (`exemplar`). Loader:
`scripts/patterns.ts` (`loadPatterns`).

**Format decision:** structured config is `.yml` or `.json`; markdown is for prose. A pattern is
therefore plain YAML fields. Prose appears only inside string fields (`description`). There is no
markdown frontmatter convention.

## Locations

- Plugin defaults: ids namespaced `shipwright/<id>`, shipped as opinionated, overridable examples in `references/patterns/*.yml` (the CLI loads that directory unless `--no-defaults` is passed). Each carries `applies_when` so it is inert on a repo without that layout. Shipped: `layering`, `no-client-side-filtering`, `required-scope-argument` and `config-format`. Override with `extends` or disable with a reason.
- Repo patterns: `.shipwright/patterns/*.yml`, one pattern per file, un-namespaced ids.
- Baselines: `.shipwright/patterns/baselines/<id>.json`, using the full id, so a default lands at `baselines/shipwright/<id>.json` and never shares a file with a same-named repo pattern.

## What the defaults read

**Test files.** Every shipped default that reads code (all but `config-format`) has the same
`detector.exclude`: `*.test.*`, `*.spec.*` and `*.fixtures.*` files, anything under a `test`,
`tests`, `__tests__`, `__mocks__`, `test-helpers`, `test-support`, `e2e` or `fixtures` folder, and
`dist/`. To check one of these places again, override with `detector.replace: [exclude]` and give
the `exclude` list you want (`[]` reads everything).

**`services/` folders.** `required-scope-argument` treats two things as a service layer: files directly in a top-level `services/` (`services/billing.ts`), and any nested `services/`
folder (`src/services/users/index.ts`). A folder inside a top-level `services/` is taken to be a
whole deployable service, so `services/<name>/src/index.ts` is not read as layer code; the service's
own `routes/`, `handlers/`, `tools/` and `services/` folders still are.

A repo whose top-level `services/` holds layer subfolders (`services/users/index.ts`) adds
`services/**/*.ts` in an override. `paths` and `applies_when` replace the default's lists, so restate
the other globs you want. Set **both**: the guard uses the same globs as `paths`, so with `paths`
alone the pattern can stay under `notApplicable`, with no error.

```yaml
id: scope-argument
extends: shipwright/required-scope-argument
paths: ["services/**/*.ts", "*/**/services/**/*.ts", "**/repositories/**/*.ts"]
applies_when: ["services/**/*.ts", "*/**/services/**/*.ts", "**/repositories/**/*.ts"]
```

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
- `extends: shipwright/<id>`: the repo pattern takes the default's fields, replaces any top-level
  field it sets (`paths`, `applies_when` and the rest, lists included), and merges `detector` one
  setting at a time. It replaces the default (the default no longer runs).
- Disable a default with a file whose `id` is the default id and `disabled: <reason>`; no other
  fields are allowed. A blank reason, or an id with no such default, is an error.

### `detector` settings in an override

| Settings | In an override |
|---|---|
| Lists: `exclude`, `allow` | **Add** to the default's list; repeated entries count once |
| String or list: `from`, `home`, `function` | **Add** the same way; a string counts as one entry |
| Everything else, including the regexes `pattern` and `shape` | **Replace** the default's value |

To replace a list, name it in `detector.replace`. The override's value is then used alone, and an
empty list clears the default's (a string-or-list setting cannot be empty). Each name must be one of
the list settings above and be set in the same file; `replace` is allowed only with `extends`.

```yaml
id: thin-handlers
extends: shipwright/layering
detector:
  replace: [from]
  from: ["**/dao/**"] # the only data layer
```

An override that changes `detector.type` adds only to `exclude`: the other settings mean something
else under another type, so they replace.

Older plugin versions do not know the adding behaviour. Until you upgrade, they:

- replace a default list with yours. `allow`, `exclude` and `home` overrides that only add entries
  then report **more**, but `from` and `function` ones detect **less**;
- ignore `replace`, and replace the list anyway.

## Validation

Every error names the file and the field (`<file>: <field>: <message>`), and the loader reports all
of them at once. Unknown fields, bad enums, malformed YAML, duplicate ids and unknown `extends` or
disable targets are rejected. A file that extends or disables a retired default, or uses a retired
detector type, gets an error naming it and what to do
([retired defaults and detector types](https://github.com/app-vitals/shipwright/blob/main/docs/migration.md)).

## Example

```yaml
id: strict-layering
extends: shipwright/layering
severity: critical
paths: ["src/**", "scripts/**"]
```

## Detectors

Built-in detectors live in `scripts/pattern-detectors.ts`.
Every detector type also takes `exclude`, a list of file globs that are never read (nothing is
excluded unless the pattern sets it; the defaults that read code [exclude test files](#what-the-defaults-read)). A violation carries `file`, `line`,
`snippet` and the pattern id, ordered by file, line, snippet. Baselines match on file plus snippet,
never the line number. In JS/TS files (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.mts`, `.cts`)
comments are blanked before text matching, so prose cannot trip or hide a violation. Other files are
matched as raw text, so a `forbidden-pattern` hit in a shell, YAML or Markdown comment still counts.

| `detector.type` | Options | Violation |
|---|---|---|
| `import-boundary` | `from`: glob or list of globs matched against the import specifier and the specifier resolved against the importing file; `allow_type_imports: true` ignores `import type` | An import, re-export, dynamic `import()` or `require()` of a matching module in a file under `paths` |
| `forbidden-pattern` | `pattern`: regex source; `flags`: optional regex flags; `allow`: optional list of regex sources, and a match on a line matching any of them is skipped | A match in the text of a file under `paths`, comment-stripped for JS/TS (one violation per line) |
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

## Exemptions

A reviewed false alarm or intended grant goes in `patternExemptions` in
`.shipwright/suppressions.yml`, with a reason ([fields](suppressions-schema.md#pattern-exemptions)).
Baselines are for debt. There is no inline comment form.

An entry matches on pattern id, `file` and `snippet`, never a line number, and covers **one**
occurrence: two identical lines need two entries. An exempted occurrence is in neither `new` nor
`known`; it is counted in `exempted`. Exemptions apply before baselines, so a baseline entry for an
exempted line goes stale, the baseline flags never add it, and the `--base` tree is exempted the
same way. A pattern id that extends a default is the repo pattern's own id.

- **Stale:** an entry, expired or not, that matches no occurrence (including an unknown, disabled or
  not-applicable pattern). It is listed in `staleExemptions` and fails the run until removed;
  `--update-baseline` does not touch it. With `--no-defaults`, `shipwright/` entries cannot be
  evaluated and are skipped.
- **Expired:** an `accepted_risk` entry past `expires` stops exempting; the occurrence returns.

Copy `snippet` from `pattern-check` output (a violation's `snippet`, the same text a baseline holds):

| `detector.type` | `snippet` |
|---|---|
| `forbidden-pattern` | The trimmed source line of the match, comments included |
| `import-boundary` | The trimmed line carrying the module string (two flagged imports on one line need two entries) |
| `forbidden-path` | The file path |
| `single-home` | The trimmed line of the definition |
| `required-parameter` | The trimmed line of the parameter; for a missing one (`require_present`), the line where the reported match starts |

## CLI

`bun scripts/pattern-check.ts [--repo <dir>] [--defaults <dir> | --no-defaults] [--base <ref>] [--metrics] [--update-baseline] [--init-baseline]`
runs every enabled `enforce` pattern (exemplars are skipped) and prints one JSON document:
`patternsDeclared` (0 with an empty `patterns` list when none are declared), per-pattern
`new` / `known` / `stale` / `counts` / `exempted`, `totals` (with `exempted` and `staleExemptions`), the
`staleExemptions` list, `configErrors` and `disabled`. `--metrics` adds a `metrics` key with
per-pattern baseline sizes (known + stale entries in the baseline file) and totals.
Exit codes: `0` no new or stale violations, no stale exemption and no invalid config, `1` otherwise, `2` usage error,
pattern load error, invalid `patternExemptions` or unresolvable `--base` (stdout is `{error, errors}`). Header of
`scripts/pattern-check.ts` has the full shape.

The same run checks the JSON and YAML files Shipwright reads under `.shipwright/` against the JSON
Schemas in [`schemas/`](schemas/pattern.schema.json), with or without defaults. `configErrors` lists
each problem as `{file, field, message}`, never a value. Absent and unknown files are ignored.
`--base` does not apply to it: an invalid file fails even when the change did not touch it.

When `--defaults` is omitted the CLI loads the plugin's own `references/patterns`, found next to the
script; `--defaults <dir>` loads another directory instead. `--no-defaults` loads none, so a repo
pattern that `extends` or disables a default then fails to load. The two flags are exclusive. The
lookup is CLI behaviour: a programmatic `loadPatterns` or `check()` caller loads only the directory it
passes.

`--base <ref>` reports as **new** only what was introduced since `<ref>`: occurrences in excess of
both the baseline and the tree at `<ref>`, counted per file plus snippet, so a violation that was
already there is not reported even without a baseline entry, while an added identical copy is. The
base tree is checked with the working tree's patterns; the working tree (uncommitted and untracked
files included) is the head; nothing in a git-ignored file is reported as new. `known`, `stale`, the
baseline flags and the exit codes are unaffected.
The ref is compared as given, with no implicit merge base: to report what a branch introduced, pass
`git merge-base <target> HEAD`. Submodule contents are not in the base tree, so violations in them
count as new.
