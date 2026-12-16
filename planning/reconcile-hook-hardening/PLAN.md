# Plan: reconcile-hook-hardening

## Pass 1 — 2026-12-09 — specs 1

### Design
Wait-for-new-admin: rely on the platform. Argo CD PostSync runs only after the app is Healthy; Helm `--wait` blocks post-upgrade hooks until the rollout completes. Neither is meaningful without a readiness probe, which the admin Deployment lacks (admin `/health` is a bare `{status:"ok"}`, no version). Add a probe on `/health`, document `--wait`, keep the hook's `/health` poll as fallback. Rejected: `kubectl rollout status` in the Job (extra SA/Role/RoleBinding + kubectl image); version-compare on `/health` (API change, breaks on sha-tagged images). Known gap: Helm without `--wait` can still hit the old pod; documented.

Soft-fail: `failurePolicy: fail|ignore` (default `fail`); `ignore` logs loudly and exits 0.

### Tasks
| Task | Depends on | HITL |
|---|---|---|
| reconcile-hook-hardening-1.1 feat(chart): add admin readiness probe on /health | — | |
| reconcile-hook-hardening-1.2 feat(chart): add failurePolicy to reconcile hook | — | |

Both safe to deploy standalone: yes (additive, defaults preserve behavior).

## Pass 2 — 2026-12-09 — specs 1

### Correction
Pass 1 assumed the admin Deployment had no readiness probe (read from `admin-deployment.yaml`, which is a one-line include of the `agent-platform` library chart). The library chart (0.5.1) already ships `readinessProbe` on `/health/ready` and a `livenessProbe` on `/health`, so task `-1.1` was unachievable and is cancelled. Helm `--wait` and Argo CD health already mean "serving".

### Tasks
| Task | Depends on | HITL |
|---|---|---|
| reconcile-hook-hardening-2.1 fix(chart): reconcile hook polls /health/ready and docs require Helm --wait | 1.2 | |

Depends on 1.2 (open PR #6182) because both edit the hook script and the provisioning docs; sequencing avoids conflicts. Safe to deploy standalone: yes.
