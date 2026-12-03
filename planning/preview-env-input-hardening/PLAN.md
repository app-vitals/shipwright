# Plan: preview-env-input-hardening

Spec: `planning/preview-env-input-hardening/PRODUCT-SPEC.md`

## Pass 1

### Technical design

Two independent layers, so either one alone still holds:

- **Source validation**: `readMetricsBasePath` (`scripts/preview-env.ts`) validates the value read from the PR's `examples/values-preview.yaml` against `^(/[A-Za-z0-9._~-]+)*$` after trimming trailing slashes, and throws a clear error otherwise.
- **Safe sink**: the `preview:canary` and `preview:e2e` entries in `Taskfile.yml` stop using `set -a; . "$ENV_FILE"`. A small trusted loader parses `KEY=value` lines (keys restricted to `[A-Z_][A-Z0-9_]*`, values taken literally) and exports them without evaluation.
- **Docs**: a short note in the preview setup docs about the `pull_request_target` Actions policy.

The preview workflow file does not change.

### Tasks

| Task | Title | Depends on | Layer | Hrs | Cx | Model | HITL |
|---|---|---|---|---|---|---|---|
| preview-env-input-hardening-1.1 | fix: validate the preview metrics base path | — | CLI | 2 | 2 | haiku | |
| preview-env-input-hardening-1.2 | fix: load the preview env file without shell evaluation | — | CLI | 4 | 3 | sonnet | |
| preview-env-input-hardening-1.3 | docs: note the pull_request_target Actions policy in the preview setup docs | — | Shared | 1 | 1 | haiku | |

### Dependency map

```
[START]
  ├─ preview-env-input-hardening-1.1 (no deps)
  ├─ preview-env-input-hardening-1.2 (no deps)
  └─ preview-env-input-hardening-1.3 (no deps)
```

### Breaking change safety

All tasks are additive or tighten input handling; no interface is removed. A previously accepted `basePath` containing characters outside the allowlist would now be rejected — the shipped value (`/dashboard`) is valid. Safe to deploy standalone: yes for every task.

### Decision Log

- Hardening depth: both layers (validation and non-evaluating loader) — chosen by the requester.
