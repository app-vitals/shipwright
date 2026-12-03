# Preview Env Input Hardening — Product Specification

**Session**: preview-env-input-hardening
**Status**: Draft

## Overview

Harden how the preview environment bring-up handles values that come from the pull request under test, so that values taken from the PR are only ever treated as data and never evaluated as shell code. Also document the Actions policy the label-triggered preview workflow depends on.

## Features

### Feature 1: Validate the metrics base path
`readMetricsBasePath` in `scripts/preview-env.ts` returns `metrics.provider.basePath` from the PR's preview values file. It must accept only URL path segments (`^(/[A-Za-z0-9._~-]+)*$`, after trailing-slash trimming) and throw otherwise.

### Feature 2: Load the env file without shell evaluation
`task preview:canary` and `task preview:e2e` must read the env file written by the bring-up script as `KEY=value` data, not with the shell `source` builtin.

### Feature 3: Document the Actions policy
The preview setup docs must state that the label-triggered workflow needs the repository's Actions policy to allow the `pull_request_target` event on public repositories.

## Success Criteria
- A `basePath` containing shell metacharacters or newlines is rejected before any file is written.
- No Taskfile entry evaluates the preview env file as shell; a content test enforces this.
- The setup docs mention the Actions policy requirement.
