# agent-platform 0.5.0 fallout

## Problem

Bumping the `agent-platform` library chart to 0.5.0 caused two failures.

1. **Whisper crash-loops.** 0.5.0 runs whisper as uid 1000. The image downloads its model under `$HOME`, which resolves to `/` for that user: `PermissionError: [Errno 13] Permission denied: '/.cache'`.
2. **Helm CI is red.** Two unit tests still expect a `ClusterRole` for cross-namespace provisioning. 0.5.0 renders a `Role` in the target namespace, which is intended.

The bump merged anyway because the merge gate only reads required checks and Helm is not one.

## Design

### Whisper (app-vitals/agent, `charts/agent-platform/templates/_whisper.tpl`)

- Stay non-root. Mount an `emptyDir` at `/cache` and set `HOME=/cache`.
- Add a readiness probe on `/health`, which returns 503 until the model has loaded.
- Add a kind boot check to `agent` CI: render the whisper Deployment and Service from the library fixture consumer, apply them, wait for `kubectl rollout status`.
- Bump the library chart to 0.5.1. Publishing keys off the version, and the publish dispatches the bump to shipwright.

### Merge gating (app-vitals/shipwright)

Follow the pattern already used in sibling repos: one job named `CI` that needs every other CI job, and branch protection requiring only `CI` and the title lint. Helm jobs move under `ci.yml` (as a called workflow) so the gate can need them. The gate accepts `success` and `skipped`, because several jobs are skipped by path.

### RBAC tests and wording (app-vitals/shipwright)

Update the two tests, the `values.yaml` comments and `docs/deploy-kubernetes-provisioning.md` to describe a namespaced `Role` and `RoleBinding` in both modes.

## Local verification of the whisper design

Run on a kind cluster (arm64) with image `v2.0.1`, rendered through the shipwright chart with a patched library.

| Case | Result |
|---|---|
| 0.5.0 as shipped | crashes with the `/.cache` error |
| Fixed template | ready in 21s, transcribed a sample clip, 142MB cached |
| Bad rollout over a working pod | old pod kept serving |
| `rollout status` on the broken config with `/health` | fails |

Samples showing "available" on the broken config, two runs of 90 samples each: no probe 7 and 8; `/docs` 1 and 1; `/health` 0 and 0.

With the patch, one library test fails as expected (it asserts there is no `env` block when no model is set). Not tested: amd64, a full chart install with voice on, the CI job itself.

## Tasks

| ID | Repo | Title | Depends on | HITL |
|---|---|---|---|---|
| agent-platform-050-fallout-1.1 | shipwright | fix: expect namespaced provisioning RBAC in chart tests and docs | none | |
| agent-platform-050-fallout-1.2 | shipwright | ci: gate merges on a single CI job that includes Helm | 1.1 | |
| agent-platform-050-fallout-1.3 | shipwright | chore: require only the CI and title checks on main | 1.2 | yes |
| agent-platform-050-fallout-1.4 | agent | fix: give whisper a writable cache and a health probe | 1.1 | |
| agent-platform-050-fallout-1.5 | shipwright | chore: verify whisper transcription after the library release | 1.4 | yes |

## Dependency map

```
1.1 ─┬─ 1.2 ── 1.3
     └─ 1.4 ── 1.5
```

1.4 waits on 1.1 so the automatic bump arrives with Helm green. It does not wait on the branch protection step.

## Breaking change safety

- **Required checks:** 1.2 keeps the existing job names, so they keep reporting. Only after `CI` has reported on `main` does 1.3 swap the required list. Open PRs may need a branch update.
- **Helm workflow triggers:** 1.2 changes how Helm runs and what its checks are called. Consumers of the workflow file or name must be updated in the same PR.
- **Readiness probe:** a consumer that overrides the whisper image with one lacking `/health` would never become ready. 1.4 documents this. The library fixture consumer pins an older tag (`v1.10.0`) than shipwright (`v2.0.1`), and only `v2.0.1` was tested.
- 1.1 is safe to deploy standalone.

## Decision log

- Whisper fix: declared cache volume plus `/health` probe, over `HOME=/tmp` only or running as root.
- Boot check lives in `agent`, which owns the template, over shipwright's kind install.
- Merge gating: a `CI` gate job, over changing the gate script or requiring Helm directly.
- Branch protection stays classic; converting to rulesets is out of scope.

## Follow-ups (not planned here)

- Install all shared library templates on a cluster in `agent` CI.
- Persistent model cache for larger whisper models.
- Shipwright docs still list the self-serve contact email that the library no longer renders.
