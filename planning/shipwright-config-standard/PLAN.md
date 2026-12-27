# Plan: shipwright-config-standard

## Pass 1

### Standard

Markdown under `docs/` and at the repository root (for example `SECURITY.md`,
`CLAUDE.md`) is for prose. Structured Shipwright config lives in `.shipwright/` as
JSON or YAML, and each file has a JSON Schema that is checked automatically.

### Today

- `shipwright/config-format` already flags markdown under `.shipwright/`.
- The one structured Shipwright config outside it is
  `docs/patrols/environments-waivers.json`.
- Some `.shipwright/` files have a written schema reference, others none. No file is
  checked against a JSON Schema.

### Design

1. Ship a JSON Schema for each file Shipwright reads under `.shipwright/`, and check
   present files against them in the existing pattern CI step. An invalid file fails.
   Files Shipwright does not know are ignored. Run the check on current repos first.
   Extend `config-format` to flag Shipwright config under `docs/patrols/`.
2. Environment waivers become `suppressions.yml` entries: rule `environment`, match
   `{check}`; `false_positive` when the check does not apply, `accepted_risk` with
   `expires` to defer. Remove the old waiver file.
3. `marketplace` runs no services: add five `environment` entries there.

### Tasks

| Task | Depends on | HITL |
|---|---|---|
| shipwright-config-standard-1.1 | - | |
| shipwright-config-standard-1.2 | 1.1 | |
| shipwright-config-standard-1.3 | 1.2@deployed | |

```
[START]
  └─ 1.1 schemas, check and written standard
        └─ 1.2 environment waivers in suppressions.yml
              └─ 1.3 marketplace entries (after 1.2 is deployed)
```

### Breaking Change Safety

- 1.1 can turn CI red on a repo with an invalid config; validate current files first.
- 1.2 removes `environments-waivers.json`. No repo in scope uses it; say so in the
  release notes for other users.
- 1.3 must wait: an older plugin rejects the whole suppressions file on an unknown rule.
