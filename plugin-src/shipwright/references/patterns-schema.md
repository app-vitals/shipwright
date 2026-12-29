# Patterns Schema

Shared reference for pattern files: structured config that declares a rule a repo enforces
(`enforce`), a rule whose hits are candidates for the agent to judge (`candidate`) or a canonical
implementation to copy (`exemplar`). Loader:
`scripts/patterns.ts` (`loadPatterns`).

**Format decision:** structured config is `.yml` or `.json`; markdown is for prose. A pattern is
therefore plain YAML fields. Prose appears only inside string fields (`description`). There is no
markdown frontmatter convention.

## Locations

- Plugin defaults: ids namespaced `shipwright/<id>`, shipped as opinionated, overridable examples in `references/patterns/*.yml` (the CLI loads that directory unless `--no-defaults` is passed). Each carries `applies_when` so it is inert on a repo without that layout. Shipped: `layering`, `authz-in-service`, `role-comparisons` (candidate), `client-factory` (candidate), `no-client-side-filtering`, `required-scope-argument`, `config-format`, and the [security defaults](#security-defaults). Override with `extends` or disable with a reason.
- Repo patterns: `.shipwright/patterns/*.yml`, one pattern per file, un-namespaced ids.
- Baselines: `.shipwright/patterns/baselines/<id>.json`, using the full id, so a default lands at `baselines/shipwright/<id>.json` and never shares a file with a same-named repo pattern.

## What the defaults read

**Test files.** Every shipped default that reads code (all but `config-format`) has the same
`detector.exclude`: `*.test.*`, `*.spec.*` and `*.fixtures.*` files, anything under a `test`,
`tests`, `__tests__`, `__mocks__`, `test-helpers`, `test-support`, `e2e` or `fixtures` folder, and
`dist/`. To check one of these places again, override with `detector.replace: [exclude]` and give
the `exclude` list you want (`[]` reads everything).

**`services/` folders.** `client-factory` and `required-scope-argument` treat two things as a service
layer: files directly in a top-level `services/` (`services/billing.ts`), and any nested `services/`
folder (`src/services/users/index.ts`). A folder inside a top-level `services/` is taken to be a
whole deployable service, so `services/<name>/src/index.ts` is not read as layer code; the service's
own `routes/`, `handlers/`, `tools/` and `services/` folders still are.

A repo whose top-level `services/` holds layer subfolders (`services/users/index.ts`) adds
`services/**/*.ts` in an override of each default. `paths` and `applies_when` replace the default's
lists, so restate the other globs you want:

- `required-scope-argument`: set **both** `paths` and `applies_when`. Its guard uses the same globs
  as its `paths`, so with `paths` alone the pattern can stay under `notApplicable`, with no error.
- `client-factory`: set `paths` only. Its guard looks for a client folder or file, not `services/`.

```yaml
id: scope-argument
extends: shipwright/required-scope-argument
paths: ["services/**/*.ts", "*/**/services/**/*.ts", "**/repositories/**/*.ts"]
applies_when: ["services/**/*.ts", "*/**/services/**/*.ts", "**/repositories/**/*.ts"]
```

## Security defaults

Each implements a principle in `principles.yml`, so the entropy scan reports it from the runner's
output instead of from the principle's text.

| Default | Principle | Detector | Allowlist to override |
|---|---|---|---|
| `shipwright/default-deny-routes` | `authn_authz_boundary` | `route-auth` | `public`, `mounted_behind_auth` |
| `shipwright/constant-time-secrets` (candidate) | `authn_authz_boundary` | `secret-comparison` | `allow` |
| `shipwright/no-secrets-in-logs` | `secrets_in_logs` | `secret-logging` | `allow` |
| `shipwright/least-privilege-tokens` | `least_privilege_tokens` | `forbidden-pattern` | `allow` |
| `shipwright/privileged-role-names` (candidate) | `least_privilege_tokens` | `forbidden-pattern` | `allow` |

`least-privilege-tokens` reads workflow and infrastructure files (`.github/workflows`, `*.tf`, and
YAML or JSON under `k8s`, `kubernetes`, `charts`, `terraform`, `infra` or `iam`), and JS/TS under
`k8s`, `kubernetes`, `terraform` or `infra`; `privileged-role-names` reads all other JS/TS with the
same regex. Both skip a line that is only a single-line description value (Terraform `description` or
`error_message`, YAML or JSON `description`); a grant on the same line as a description inside an
object still reports. A multi-line description is read as code.

Allowlists live in the pattern's `detector` options, so a repo changes them with an override that
`extends` the default. A list in the override adds to the default's list
([merge rules](#merge-rules)). For example, to declare a public webhook route and keep the default
health probes:

```yaml
id: route-default-deny
extends: shipwright/default-deny-routes
detector:
  public: ["POST /webhooks/*"]
```

## Fields

| Field | Required | Type | Notes |
|---|---|---|---|
| `id` | yes | string | Lowercase letters, digits, dashes. Defaults use `shipwright/<id>`; repo ids must not use a namespace. |
| `kind` | yes* | `enforce` \| `candidate` \| `exemplar` | `candidate`: hits are listed for the agent to judge and never fail the check; no baseline. An `extends` override inherits the kind and may set `kind: enforce`. |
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
| Lists: `exclude`, `allow`, `public`, `mounted_behind_auth`, `guard_names`, `secret_names`, `logger_names`, `safe_callees` | **Add** to the default's list; repeated entries count once |
| String or list: `from`, `home`, `function` | **Add** the same way; a string counts as one entry |
| Everything else, including the regexes `guard`, `names`, `loggers`, `safe`, `pattern` and `shape` | **Replace** the default's value |

To replace a list, name it in `detector.replace`. The override's value is then used alone, and an
empty list clears the default's (a string-or-list setting cannot be empty). Each name must be one of
the list settings above and be set in the same file; `replace` is allowed only with `extends`.

```yaml
id: route-default-deny
extends: shipwright/default-deny-routes
detector:
  replace: [public]
  public: ["GET /healthz"] # the only public route
```

An override that changes `detector.type` adds only to `exclude`: the other settings mean something
else under another type, so they replace.

A regex key and its name list combine: a name matches when the regex (the default's, or yours) matches
**or** the name is in the list. So add to the list to extend a rule, and set the regex to redefine it.

Older plugin versions know neither the new keys nor the adding behaviour. Until you upgrade, they:

- replace a default list with yours. `allow`, `public`, `mounted_behind_auth`, `exclude` and `home`
  overrides that only add entries then report **more**, but `from` and `function` ones detect **less**;
- ignore `guard_names` and `safe_callees`, so they report **more**;
- ignore `secret_names` and `logger_names`, so they detect **less**;
- ignore `replace`, and replace the list anyway.

## Validation

Every error names the file and the field (`<file>: <field>: <message>`), and the loader reports all
of them at once. Unknown fields, bad enums, malformed YAML, duplicate ids and unknown `extends` or
disable targets are rejected.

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

## Security detectors

Source-text detectors in `scripts/pattern-security-detectors.ts`. They read JS/TS only, with no
type information: names and shapes decide, so expect to declare a few allowlist entries.

A **secret name** is an identifier, property, string key, header name or callee whose name,
lowercased with `-` and `_` removed, ends with `token`, `secret`, `password`, `apikey`,
`signature`, `hmac`, `digest`, `authorization`, `authheader`, `privatekey` or `credential`
(add names with `secret_names`, or override the rule with the `names` regex).

| `detector.type` | Options | Flags |
|---|---|---|
| `route-auth` | `guard` (regex naming auth middleware), `guard_names` (more guard names), `public` (list of `METHOD /path` or `/path`), `mounted_behind_auth` (list of file globs) | A route registration that nothing allows (see below) |
| `secret-comparison` | `names`, `secret_names`, `allow` (operand names that skip the comparison) | `==`, `===`, `!=`, `!==` with a secret-named operand, including a template literal with interpolation. Spared: a plain literal, `null`, `undefined` or boolean on the other side, `typeof`, and `.length` |
| `secret-logging` | `names` (also matches `headers` and `cookie`), `secret_names`, `allow`, `loggers` (regex for the receiver; default `console`, `logger`, `log`, `*Logger`), `logger_names`, `safe` (regex for redacting callees; default `redact\|mask\|hash\|fingerprint`), `safe_callees` | A log call whose arguments, including `${}` interpolations, write a secret-named value. Spared: string contents, object keys, other properties such as `.length`, `!x`, `typeof x`, `Boolean(x)`, comparisons, ternary conditions and redacted arguments |

The name lists hold exact names, not regexes, compared the way the matching regex compares. A
`logger_names` or `safe_callees` entry that is not a single identifier (`app.audit`) is an error:

| List | A name matches |
|---|---|
| `guard_names` | A whole identifier in a middleware argument, case included: `requireAdmin` matches `requireAdmin` and `requireAdmin()`. A dotted name such as `auth.required` matches that member chain. Write no parentheses |
| `secret_names` | The whole secret name, ignoring case, `-` and `_` (`user_pin` matches `userPin`). `allow` still wins |
| `logger_names` | The one identifier before the method, case included: `audit` matches `audit.info()` and `ctx.audit.info()` |
| `safe_callees` | The callee's own name, ignoring case: `scrub` matches `scrub(x)` and `util.scrub(x)`, not `scrubAll(x)` |

`route-auth` reads Hono, Express and zod-openapi style registrations:
`receiver.get|post|put|patch|delete|all(path, ...)` and `receiver.openapi(route, handler)`, where
the receiver is `app`, `router`, `server`, `*App`, `*Router`, `*Routes`, a variable assigned a
router instance, or a chain on one. A `createRoute({...})` in the same file supplies the method,
path and middleware; otherwise the route is named by its identifier. A route is allowed when:

1. an argument other than the path, outside any handler body, names a guard (for `openapi`, the
   `createRoute` `middleware` field counts; `security` is documentation and never does);
2. an earlier `use()` with a guard on the same receiver in the same file covers it (the receiver is the
   variable visible at the route under lexical scope, so a same-named router in another block or
   function does not count): no path, `*`, a
   `/x/*` prefix or the exact path, with `:id` and `{id}` equivalent;
3. it is listed in `public` (a path may end in `/*`);
4. its file matches `mounted_behind_auth`, the routers a parent app mounts behind auth. List only
   files whose mount you have checked: the detector cannot see across files; or
5. its file is covered by a route sweep test listed under `auth.sweep_tests` in
   `.shipwright/security.yml` ([what counts as covered](security-contract-schema.md#route-sweep-tests)).

**For a covered file, the sweep test is what protects it, so it must enumerate the app's routes**
and assert that each one not declared public rejects an unauthenticated call. `pattern-check` does
not run the sweep or check what it asserts, and no route in a covered file is reported. A sweep over
a hand-written list of routes leaves the others in that file unchecked.

A missing or invalid contract, or one with no `sweep_tests`, covers nothing. With `--base`, the base
tree is judged by its own contract and sweeps, so a change that removes coverage reports the file's
routes as new. A baseline entry or exemption for a file that becomes covered is stale and fails the
run until removed.

A guard installed conditionally still counts, and routes registered through a project's own wrapper
function are not seen.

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
| `secret-comparison` | The trimmed line of the operator |
| `secret-logging` | The trimmed line of the secret-named value |
| `route-auth` | The trimmed line of the route call when it holds the path argument, else `METHOD /path` |

## CLI

`bun scripts/pattern-check.ts [--repo <dir>] [--defaults <dir> | --no-defaults] [--base <ref>] [--metrics] [--update-baseline] [--init-baseline]`
runs every enabled `enforce` and `candidate` pattern (exemplars are skipped) and prints one JSON document:
`patternsDeclared` (0 with an empty `patterns` list when none are declared), per-pattern
`new` / `known` / `stale` / `counts` / `exempted`, `totals` (with `exempted` and `staleExemptions`), the
`staleExemptions` list, `configErrors` and `disabled`. Candidate patterns are listed apart under
`candidates` (`id`, `severity`, `route`, `principle`, `hits`, `exempted`) and counted in
`totals.candidates`; `patterns`, `patternsDeclared`, `new` / `known` / `stale` and `--metrics` cover
enforced patterns only. Candidates never change the exit code and never read or write a baseline;
`patternExemptions` still apply to them, and a stale one still fails. With `--base`, a candidate's
`hits` hold only what the change introduced, and each `new` entry and hit has `lines`, the lines of every copy in the
file. `entropy-scan` judges the hits; `scripts/candidate-judgments.ts` remembers the dismissals in the task store. `review`
settles the hits a pull request introduces, violations included, through `scripts/review-pattern-gate.ts`. `--metrics` adds a `metrics` key with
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
