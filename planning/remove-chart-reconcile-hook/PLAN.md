# Plan: remove-chart-reconcile-hook

## Pass 1 — 2026-12-14 — specs 1

### Design
Chart-only removal of the opt-in post-install/post-upgrade agent reconcile hook, plus docs. One PR, no deprecation shim (no consumers).

- **Templates:** delete `agent-reconcile-job.yaml`; drop `shipwright.validate.reconcileOnUpgrade` and its call plus check-9 comment in `_validation.tpl`; drop the hook allowance (and header comment) in `service-networkpolicy.yaml`.
- **Values:** remove `agent.provisioning.reconcileOnUpgrade` (incl. its comment block) from `values.yaml` and `values.schema.json`.
- **Tests:** delete `agent_reconcile_on_upgrade_test.yaml`; remove the two hook cases from `service_networkpolicy_test.yaml`.
- **Docs:** `charts/shipwright/README.md`, `docs/deploy-kubernetes-provisioning.md`, `docs/deploy-kubernetes-networking.md`. Drop the hook, the `--wait` guidance and the `#reconcile-on-upgrade-opt-in` section/links. Document `SHIPWRIGHT_K8S_AGENT_STARTUP_RECONCILE=full` via `admin.extraEnv` (shared identity only, platform >= 1.215.0, changed agents restart so upgrade in an idle window). perAgent: rewrite the shared->perAgent migration step as manual (helm upgrade; `POST /agents/reconcile?dryRun=true`; `POST /agents/reconcile`, repeat until `noOwner` is empty), and state that in perAgent mode operators run `POST /agents/reconcile` after each upgrade.
- Leave `planning/` and `charts/shipwright/CHANGELOG.md` history alone. No new chart value; no change to the startup reconcile or the endpoint.
- **Breaking change:** PR title `feat(chart)!: ...`; PR body carries the release-note line from the addendum.

### Findings
- The admin Deployment already has a readiness probe on `main`: `admin-deployment.yaml` only includes the `agent-platform.admin.deployment` library template (so grepping the file finds nothing), and `charts/shipwright/tests/admin_workload_test.yaml` (lines ~22-42) asserts it (`/health/ready`, port 3001, `successThreshold: 2`). This PR must not touch it; the identical-render diff plus that existing test cover it. Decided (Dan): no probe work in scope.
- Do not remove the cert-manager bootstrap hook Job (`cert-manager-bootstrap-job.yaml`, CNH-7.1; referenced in `_helpers.tpl` ~709 and `docs/deploy-kubernetes-addons.md` ~379). It is a separate post-install/post-upgrade hook and must stay, so do not widen greps for "post-upgrade hook" into it; only `agent-reconcile-job.yaml` and its references go.

### Tasks
| Task | Depends on | HITL |
|---|---|---|
| remove-chart-reconcile-hook-1.1 | — | no |

### Breaking Change Safety
Removes a value key; schema disallows unknown keys, so consumers with the key (even `enabled: false`) fail validation. Consumers: none known. Atomic in one PR. Safe to deploy standalone: yes (given no consumers).

### Decision Log
- perAgent migration: rewrite as manual `POST /agents/reconcile` flow (Dan).
- Admin readiness probe: exists on main (rendered by the library chart, asserted in `admin_workload_test.yaml`); not in scope, this PR must not touch it (Dan).
