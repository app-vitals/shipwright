# Remove the chart's post-upgrade agent reconcile hook

## Background
The shipwright chart has an opt-in Helm/Argo post-install/post-upgrade hook
(`agent.provisioning.reconcileOnUpgrade`, added in #6175, #6182 and #6189). It
POSTs /agents/reconcile after an upgrade so existing agents move to the new
agent image. Nothing uses it.

It is also unsafe for installers that don't wait for pods, such as Flux with
`disableWait`. The hook can run against the previous admin pod and reconcile
agents to the previous image, and a failed hook fails the upgrade.

app-vitals/agent#682 replaced it. `SHIPWRIGHT_K8S_AGENT_STARTUP_RECONCILE=full`
makes admin's startup reconcile also correct image, env and resource drift. It
runs inside the new admin, never throws, and works for every installer. It
requires platform >= 1.215.0 and shared identity mode: admin refuses `full`
with perAgent.

## Scope
Remove the hook entirely. Breaking consumers is acceptable because none exist,
so there is no deprecation period and no accept-and-ignore shim.

- Delete `charts/shipwright/templates/agent-reconcile-job.yaml`.
- Remove the `shipwright.validate.reconcileOnUpgrade` helper and any call to it
  in `templates/_validation.tpl`.
- Remove `agent.provisioning.reconcileOnUpgrade` from `values.yaml` and
  `values.schema.json`.
- Remove the hook-specific allowance from `templates/service-networkpolicy.yaml`.
  Keep everything else in that template unchanged.
- Delete `tests/agent_reconcile_on_upgrade_test.yaml`. Remove only the
  hook-related cases from `tests/service_networkpolicy_test.yaml`.
- Docs: in `charts/shipwright/README.md`, `docs/deploy-kubernetes-provisioning.md`
  and `docs/deploy-kubernetes-networking.md`:
  - Drop the hook and the "requires Helm --wait" guidance.
  - Document the replacement: existing agents move to a new agent image when
    admin has `SHIPWRIGHT_K8S_AGENT_STARTUP_RECONCILE=full` (set through
    `admin.extraEnv`). This works in shared identity mode only and needs
    platform >= 1.215.0.
  - Note that changed agents restart, so upgrade in an idle window.
- Leave `planning/` history alone.

## Out of scope
- No new chart value for STARTUP_RECONCILE. `admin.extraEnv` is sufficient.
- No change to the startup reconcile itself or to POST /agents/reconcile.

## Acceptance
- `git grep -i -E 'reconcileOnUpgrade|agent-reconcile'` returns nothing
  outside `planning/`.
- `helm lint` and the chart's helm-unittest suite pass.
- `helm template` with default values renders the same before and after,
  except that the hook-related content is gone. Diff the two renders to
  confirm.
- The values schema no longer lists `reconcileOnUpgrade`.
- The PR title is a Conventional Commit marked breaking, e.g.
  `feat(chart)!: remove the post-upgrade agent reconcile hook`.


---

# Addendum: remove the chart's post-upgrade agent reconcile hook

Additions to `remove-chart-reconcile-hook.md`. Where the two differ, this file
wins.

## Scope additions

### Keep the admin readiness probe
The hook hardening work added a readiness probe to the admin Deployment so that
Helm `--wait` and Argo CD health mean "admin is serving". The probe is useful
without the hook, so keep it. Remove only the hook and the docs that exist
because of it, such as the "use `helm upgrade --install --wait` for the hook"
note. Don't remove the probe or the `/health` endpoints it checks.

### perAgent migration goes back to a manual reconcile
`SHIPWRIGHT_K8S_AGENT_STARTUP_RECONCILE=full` does not replace the hook in
perAgent identity mode, because admin refuses to start with `full` there. In
`docs/deploy-kubernetes-provisioning.md`, the "move a cluster from `shared` to
`perAgent`" steps (around L404) currently say to upgrade with the hook and
`reconcileOnUpgrade.allowIdentityMoves: true`. Rewrite that step as manual:

1. Run `helm upgrade` with `identityMode: perAgent` and the values above.
2. Run `POST /agents/reconcile?dryRun=true` and review the result.
3. Run `POST /agents/reconcile`. Check `migrated` and `noOwner`. Set owners and
   run the reconcile again until `noOwner` is empty.

Keep the steps that come before and after (bootstrap setup, owners on every
agent, archiving the shared rule and service account). Where the docs describe
the startup reconcile as the way to move agents to a new image, say that it
applies only in shared identity mode. In perAgent mode, operators run
`POST /agents/reconcile` after each upgrade.

### Breaking-change note
Removing the value breaks anyone who has `agent.provisioning.reconcileOnUpgrade`
in their values, even `enabled: false`, because `values.schema.json` disallows
unknown keys. Besides the `!` in the PR title, add this line to the PR body
where release notes will pick it up:

> Remove `agent.provisioning.reconcileOnUpgrade` from your values, or schema
> validation fails. To move existing agents to a new image on upgrade, set
> `SHIPWRIGHT_K8S_AGENT_STARTUP_RECONCILE=full` through `admin.extraEnv`
> (shared identity mode only).

## Acceptance changes
- Use a wider grep outside `planning/`:
  `git grep -i -E 'reconcileOnUpgrade|agent-reconcile|reconcile hook|post-upgrade hook|allowIdentityMoves|failurePolicy' -- ':!planning'`.
  `failurePolicy` can also match unrelated things, such as webhook
  configuration, so check each hit instead of requiring zero. Every other term
  should return nothing.
- With default values, the `helm template` renders before and after must be
  **identical**. The hook is off by default, so nothing hook-related renders
  today. Any diff means something else changed, for example the readiness
  probe.
- The admin Deployment still has its readiness probe, both by default and with
  provisioning enabled.
- The perAgent migration steps in `docs/deploy-kubernetes-provisioning.md`
  describe the manual `POST /agents/reconcile` flow and don't link to the
  removed `#reconcile-on-upgrade-opt-in` section. No doc keeps a broken link to
  that anchor.
