# Security Class Catalog Schema

Shared reference for `references/security-class-catalog.yml`, the generic vulnerability-class
catalog that security-scan rules, the SAST mapping and fix routing read. The catalog is a data
file, not markdown: the plugin generator only handles markdown, so the YAML is hand-maintained
directly in the plugin's `references/` directory (shipped with the plugin as-is).

## File shape

```yaml
version: 1
owasp_edition: "2025"
severity_policy: [...]
classes:
  - id: access-control-gap
    name: Access-control gap
    owasp: A01
    cwe: [CWE-284]
    detection: contract-review
    precision: medium
    best_practice: Every route enforces authorization; default policy is deny.
    fix_options:
      - id: central-middleware
        description: Enforce authorization in shared middleware.
        route: plan
```

## Class keys

| Key | Required | Type | Notes |
|---|---|---|---|
| `id` | yes | kebab-case string | Stable and unique; never reused. |
| `name` | yes | string | Human-readable name. |
| `owasp` | yes | `A01`..`A10` | OWASP Top 10:2025 category (A01 Broken Access Control through A10 Mishandling of Exceptional Conditions). |
| `cwe` | yes | list of `CWE-<n>` | At least one. |
| `detection` | yes | enum | `sast-mapped`, `contract-review`, `posture` or `manual`. |
| `precision` | yes | enum | `high`, `medium` or `opt-in`. |
| `best_practice` | yes | string | The default the class is judged against. |
| `fix_options` | yes | list | At least one; each has `id`, `description` and `route`. |

`route` is one of `auto`, `review` or `plan`.

### Detection approaches

- `sast-mapped`: a SAST rule detects it mechanically.
- `contract-review`: judged against the repo's security contract by a reviewer.
- `posture`: a configuration or repo-posture check.
- `manual`: **no mechanical detection.** Present as a review prompt, never reported as a detection.

### Precision tiers and opt-in

A rule whose class precision is below the default tier (`high`) is recorded only when the contract
opts in. `medium` and `opt-in` classes are below the default tier. The contract opts in by listing
class ids under the top-level `precision_opt_in` key (see `security-contract-schema.md`). A class
with `precision: opt-in` is recorded only when listed; a `medium` class is likewise recorded only
when listed or when the scan runs at the medium tier.

## Severity policy

Stated in the catalog under `severity_policy`:

- Missing contract finding: `low`.
- Access-control finding with a contract that declares the auth model: `high`.
- Access-control finding judged on defaults only: `medium`.
- SAST findings keep the tool's severity.

## Validation

`security-catalog.unit.test.ts` parses the catalog and checks every rule above, that class ids are
unique, and that neither the catalog nor this document contains project-specific identifiers.
