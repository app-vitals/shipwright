# Security Contract Schema (`.shipwright/security.yml`)

Shared reference for the per-repo security contract: what a repo's owners say about its
authentication model, public surface and custom rules, so security scans can judge against
intent instead of guessing. The file lives in the **scanned repo** at
`.shipwright/security.yml`. Loading and validation are implemented in
`scripts/security-contract.ts` (`loadSecurityContract`, `parseSecurityContract`).
`pattern-check` also checks the file against [the JSON Schema](schemas/security.schema.json).

## File shape

```yaml
version: 1
auth:
  model: bearer token checked by shared middleware
  default_policy: deny
  public_routes:
    - path: /health
      reason: Liveness probe, returns no data
  route_sources:
    - "src/routes/**/*.ts"
  sweep_tests:
    - "test/auth-sweep.test.ts"
precision_opt_in:
  - csrf-origin
sast_class_overrides:
  custom.rule-x: supply-chain-ci
custom_rules:
  - id: no-raw-sql
    description: Queries go through the query builder, never string concatenation
    severity: high
notes: Free-text context for reviewers.
```

## Keys (v1)

| Key | Required | Type | Notes |
|---|---|---|---|
| `version` | yes | positive integer | Schema version; `1` today. |
| `auth` | no | mapping | Authentication and authorization model. |
| `auth.model` | no | string | How callers are authenticated. |
| `auth.default_policy` | no | string | Policy for routes not listed as public (e.g. `deny`). |
| `auth.public_routes` | no | list | Each entry needs `path` and `reason`, both non-blank strings. |
| `auth.route_sources` | no | list of strings | Globs of files that define routes. |
| `auth.sweep_tests` | no | list of strings | Globs of tests that sweep every route for auth. |
| `custom_rules` | no | list | Each entry needs `id` and `description`; `severity` is an optional string. |
| `precision_opt_in` | no | list of strings | Class ids from the security class catalog to record even though their precision tier is below the default (`high`). |
| `sast_class_overrides` | no | mapping | SAST rule id (the tool's own) to a catalog class id; wins over CWE/OWASP tag mapping when `sast-ingest` classifies results. |
| `notes` | no | string | Free text. |

### Route sweep tests

`auth.sweep_tests` is read by `security-scan` (a route module with no sweep is
`access-control-sweep-missing`) and by `pattern-check`, whose route rule (`route-auth`) does not
report a covered file ([patterns schema](patterns-schema.md#security-detectors)).

A file is covered when a file matching a `sweep_tests` glob is in the same directory, or names it:
a quoted import path that resolves to it (a directory names its `index`), its repo-relative path
written out, or, outside JS/TS, its dotted module path. A JS/TS module whose name is one word (a
root `app.ts`, or `users/index.ts` named as its directory) is named only by a relative import path
(`./app`, `../users`) or its full filename (`app.ts`), since a bare `app` or `"/users"` is ordinary
code.

**The sweep test is what protects a covered file, so it must enumerate the app's routes** and assert
that each one not declared public rejects an unauthenticated call. Neither reader runs the sweep or
checks what it asserts.

### Reserved sections

`trust_boundaries`, `secret_handling` and `audit_trail` are reserved for later versions.
They are accepted with any shape and preserved, but nothing acts on them yet.

### Owner extensions

Unknown top-level keys, and unknown keys inside known sections, are **preserved and passed
through** to callers unchanged. They are never rejected.

## Validation

Only structural errors fail: wrong type for a known key, missing `version`, malformed YAML.
`parseSecurityContract` throws `SecurityContractError` listing every error with its key path,
e.g. `auth.public_routes[0].reason: required and must be a non-empty string`.

Validate a file with `bun scripts/security-contract.ts <path>`: exit 0 when valid or absent,
exit 1 with every error printed otherwise.

## Loader result

`loadSecurityContract(repoDir)` never throws on content and returns:

- `status`: `valid`, `invalid` or `none`. A missing file is `none` ("no contract"), which is valid.
- `contract`: the parsed contract (null unless `valid`).
- `missingRecommended`: recommended sections (`auth`, `custom_rules`) the contract lacks.
- `securityProse`: raw `SECURITY.md` text from the repo root, or null.
- `errors`: validation errors when `invalid`.

An invalid file never aborts a scan: callers report the errors and treat it as no contract.
