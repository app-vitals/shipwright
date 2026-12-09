{{/*
shipwright.validate — cross-field guards for the Ingress/TLS/cert-manager
groundwork values (CNH-2.1). GROUNDWORK ONLY: as of this task, NOTHING calls
this helper from a rendered manifest (templates/ingress.yaml is untouched, and
templates/certificate.yaml's guard is unchanged behaviorally) — it exists so a
follow-up task can `{{ include "shipwright.validate" . }}` from
templates/ingress.yaml (or a dedicated validation template) once the new
values actually drive rendering. Calling it is a no-op today in every template
that doesn't invoke it.

This chart does NOT bundle an ingress controller as a subchart (unlike
postgresql) — "bundled ingress controller" throughout this helper means the
two controller flavors this chart understands and special-cases via
networking.ingress.controller: "nginx" (the long-standing default,
nginx.ingress.kubernetes.io/* annotations) and "traefik" (Traefik
entrypoints). shipwright.bundledIngressClass maps each flavor to its
conventional IngressClass name ("nginx" / "traefik" respectively) — the same
strings operators commonly use for networking.ingress.className, which is how
className and controller can end up contradicting each other below.

Checks (each `fail`s independently — first failing check wins):

  1. Both bundled ingress controllers "on" at once. `controller` is a
     single-value enum, so this can't happen via `controller` directly; the
     actual failure mode is Traefik-only config (a non-default
     networking.ingress.traefik.entrypoints) present while
     controller=nginx — a strong signal of a copy-paste/half-migrated values
     file rather than an intentional nginx deployment.
  2. `networking.ingress.controller` contradicts a `networking.ingress.
     className` that unambiguously names the OTHER bundled controller (i.e.
     className="nginx" with controller=traefik, or className="traefik" with
     controller=nginx). A className this chart doesn't recognize (e.g. "alb")
     is never a contradiction — operators are free to pair any IngressClass
     name with either controller selector.
  3. `tls.certManager.issuer.create=true` with `type=letsencrypt` (the only
     supported type today) and no `email` — Let's Encrypt's ACME protocol
     requires a contact email on every account; a chart-managed Issuer with
     none would fail at the cert-manager layer with a much less actionable
     error than failing the Helm render up front.
  4. An explicit, non-empty `networking.ingress.className` contradicts the
     bundled class implied by the DECLARED controller (shipwright.
     bundledIngressClass), covering the same className/controller mismatch as
     check 2 from the opposite direction: className differs from what
     `controller` would default to, AND className unambiguously names the
     OTHER known controller (same "no false positive on unrecognized
     className" rule as check 2 — this is intentionally the same underlying
     contradiction stated as a second, explicit acceptance-criteria-mandated
     check: "an explicit className contradicts a bundled class").
  5. `tls.certManager.enabled=true` with `tls.certManager.issuer.create=true`
     and `type=letsencrypt` (CNH-5.1's chart-managed Issuer) while
     `networking.type=gateway`. The letsencrypt branch of shipwright.
     certManager.issuerManifest always targets an HTTP-01 solver via an
     Ingress (shipwright.ingress.className), but templates/ingress.yaml only
     renders when networking.type=ingress — in gateway mode there is no
     Ingress for the solver to ever satisfy, so the chart-managed Issuer
     would render schema-valid but permanently unable to complete its ACME
     challenge. selfsigned (no ACME/no solver) and bring-your-own via
     issuerRef.name are both unaffected. The `enabled` guard mirrors
     templates/cert-manager-issuer.yaml's render guard: with
     tls.certManager.enabled=false (the default) the whole cert-manager
     integration is off and nothing would render, so this check must not
     hard-fail the render on that schema-valid-but-inert combination —
     `values.schema.json`'s issuerRef/issuer.create `anyOf` constraint itself
     only activates when `enabled=true`.
  6. `ingress-nginx.enabled=true` AND `traefik.enabled=true` at once (CNH-6.1).
     These are the two BUNDLED ingress controller SUBCHARTS (Chart.yaml
     dependencies, unrelated to the controller-dialect flags checks 1/2/4
     already cover) — installing both simultaneously would deploy two
     competing ingress controllers into the same cluster, almost certainly
     unintentional. Bundling only one (or neither, bring-your-own) is
     supported.
  7. `agent.provisioning.claudePolicy.enabled=true` (ACP-2.1) with
     agent.provisioning.enabled=false (nothing would consume the policy) or
     with empty `settings` (an empty policy is almost certainly a mistake).
     Also included from templates/agent-claude-policy-configmap.yaml so the
     check fires on every manifest render, not only from NOTES.txt.
  8. `agent.provisioning.anthropicFederation.enabled=true` with
     agent.provisioning.enabled=false (nothing would consume it), with an
     empty `federationRuleId`, `organizationId` or `serviceAccountId` (admin
     would refuse to start on the partial config), or with no agent
     ServiceAccount (serviceAccount.create=false and an empty
     serviceAccount.name — shipwright.agent.serviceAccountName would
     otherwise fall back to the namespace "default" ServiceAccount). Also
     included from templates/admin-deployment.yaml so the check fires on
     every manifest render, not only from NOTES.txt.
  9. `agent.provisioning.reconcileOnUpgrade.enabled=true` with
     agent.provisioning.enabled=false (admin would have no provisioner to
     reconcile), with an empty `adminApiKey.existingSecret` or `adminApiKey.key`
     (the hook could not authenticate), or in perAgent anthropicFederation
     identity mode without `allowIdentityMoves=true` (the full reconcile pass
     would move every existing owned agent onto a per-agent identity). Also
     included from templates/agent-reconcile-job.yaml so the check fires on
     every manifest render, not only from NOTES.txt.
*/}}
{{- define "shipwright.validate" -}}
{{- $ingress := .Values.networking.ingress -}}
{{- $controller := $ingress.controller -}}
{{- $className := $ingress.className -}}
{{- $traefikCustomized := or (ne $ingress.traefik.entrypoints.web "web") (ne $ingress.traefik.entrypoints.websecure "websecure") -}}
{{- if and (eq $controller "nginx") $traefikCustomized -}}
{{- fail "networking.ingress.controller=nginx but networking.ingress.traefik.entrypoints is customized — both bundled ingress controllers appear to be configured at once. Set networking.ingress.controller=traefik to use the Traefik entrypoints, or reset traefik.entrypoints to defaults if you meant to stay on nginx." -}}
{{- end -}}
{{- if and (eq $className "nginx") (eq $controller "traefik") -}}
{{- fail "networking.ingress.className=nginx contradicts networking.ingress.controller=traefik. Set controller=nginx, or change className to a Traefik IngressClass." -}}
{{- end -}}
{{- if and (eq $className "traefik") (eq $controller "nginx") -}}
{{- fail "networking.ingress.className=traefik contradicts networking.ingress.controller=nginx. Set controller=traefik, or change className to an NGINX IngressClass." -}}
{{- end -}}
{{- if and .Values.tls.certManager.issuer.create (eq .Values.tls.certManager.issuer.type "letsencrypt") (not .Values.tls.certManager.issuer.email) -}}
{{- fail "tls.certManager.issuer.email is required when tls.certManager.issuer.create=true and tls.certManager.issuer.type=letsencrypt (Let's Encrypt requires a contact email on every ACME account)." -}}
{{- end -}}
{{- if and .Values.tls.certManager.enabled .Values.tls.certManager.issuer.create (eq .Values.tls.certManager.issuer.type "letsencrypt") (eq .Values.networking.type "gateway") -}}
{{- fail "tls.certManager.issuer.create=true with tls.certManager.issuer.type=letsencrypt is not supported when networking.type=gateway — the chart-managed Issuer's HTTP-01 solver targets an Ingress, which never renders in gateway mode (templates/ingress.yaml only renders for networking.type=ingress), so the ACME challenge could never complete. Use tls.certManager.issuer.type=selfsigned, switch networking.type to ingress, or bring your own Issuer via tls.certManager.issuerRef.name instead." -}}
{{- end -}}
{{- $bundledClass := include "shipwright.bundledIngressClass" . -}}
{{- if and $className (ne $className $bundledClass) (or (eq $className "nginx") (eq $className "traefik")) -}}
{{- fail (printf "networking.ingress.className=%s contradicts the class implied by networking.ingress.controller=%s (%s). Align className with controller, or use an IngressClass name this chart does not special-case (e.g. \"alb\")." $className $controller $bundledClass) -}}
{{- end -}}
{{- if and (index .Values "ingress-nginx" "enabled") (.Values.traefik.enabled) -}}
{{- fail "ingress-nginx.enabled=true and traefik.enabled=true are both set — both bundled ingress controller subcharts are enabled at once. Enable only one (or neither, to bring your own)." -}}
{{- end -}}
{{- /* Dev-auth guard: auth.mode open|none has no real authentication. */ -}}
{{- if and (or (eq .Values.auth.mode "open") (eq .Values.auth.mode "none")) (not .Values.auth.allowInsecure) -}}
{{- $netType := .Values.networking.type -}}
{{- $adminSvc := .Values.admin.service.type -}}
{{- $exposed := list -}}
{{- if or (eq $netType "ingress") (eq $netType "gateway") (eq $netType "LoadBalancer") -}}
{{- $exposed = append $exposed (printf "networking.type=%s" $netType) -}}
{{- end -}}
{{- if eq $adminSvc "LoadBalancer" -}}
{{- $exposed = append $exposed "admin.service.type=LoadBalancer" -}}
{{- end -}}
{{- if $exposed -}}
{{- fail (printf "auth.mode=%s is dev auth with NO real authentication, but the chart would expose it publicly (%s). Anyone who can reach the admin service would be authenticated. Either set auth.mode=google (with auth.google.{clientId,clientSecret,allowedEmails}) or, if you accept the risk (e.g. a private network), set auth.allowInsecure=true." .Values.auth.mode (join ", " $exposed)) -}}
{{- end -}}
{{- end -}}
{{- include "shipwright.validate.claudePolicy" . -}}
{{- include "shipwright.validate.anthropicFederation" . -}}
{{- include "shipwright.validate.reconcileOnUpgrade" . -}}
{{- end -}}

{{/*
shipwright.validate.claudePolicy — the agent.provisioning.claudePolicy guards (check 7
above), split out so templates/agent-claude-policy-configmap.yaml can run just
these on every manifest render without re-running the ingress checks.
*/}}
{{- define "shipwright.validate.claudePolicy" -}}
{{- if .Values.agent.provisioning.claudePolicy.enabled -}}
{{- if not .Values.agent.provisioning.enabled -}}
{{- fail "agent.provisioning.claudePolicy.enabled=true requires agent.provisioning.enabled=true — only provisioned agent pods consume the policy." -}}
{{- end -}}
{{- if not .Values.agent.provisioning.claudePolicy.settings -}}
{{- fail "agent.provisioning.claudePolicy.enabled=true requires non-empty agent.provisioning.claudePolicy.settings." -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
shipwright.validate.anthropicFederation — the agent.provisioning.anthropicFederation
guards (check 8 above), split out so templates/admin-deployment.yaml can run just
these on every manifest render without re-running the ingress checks.
*/}}
{{- define "shipwright.validate.anthropicFederation" -}}
{{- $fed := .Values.agent.provisioning.anthropicFederation -}}
{{- if $fed.enabled -}}
{{- if not .Values.agent.provisioning.enabled -}}
{{- fail "agent.provisioning.anthropicFederation.enabled=true requires agent.provisioning.enabled=true — only provisioned agent pods use federation." -}}
{{- end -}}
{{- if eq ($fed.identityMode | default "shared") "perAgent" -}}
{{- /* perAgent: each agent gets its own SA/identity, so the shared rule, service
account and agent ServiceAccount are not required — only the org, issuer and the
admin's own bootstrap federation. */ -}}
{{- range $field := list "organizationId" "issuerId" -}}
{{- if not (get $fed $field) -}}
{{- fail (printf "agent.provisioning.anthropicFederation.identityMode=perAgent requires a non-empty agent.provisioning.anthropicFederation.%s." $field) -}}
{{- end -}}
{{- end -}}
{{- range $field := list "ruleId" "serviceAccountId" -}}
{{- if not (get ($fed.adminFederation | default dict) $field) -}}
{{- fail (printf "agent.provisioning.anthropicFederation.identityMode=perAgent requires a non-empty agent.provisioning.anthropicFederation.adminFederation.%s." $field) -}}
{{- end -}}
{{- end -}}
{{- else -}}
{{- range $field := list "federationRuleId" "organizationId" "serviceAccountId" -}}
{{- if not (get $fed $field) -}}
{{- fail (printf "agent.provisioning.anthropicFederation.enabled=true requires a non-empty agent.provisioning.anthropicFederation.%s." $field) -}}
{{- end -}}
{{- end -}}
{{- if and (not .Values.agent.provisioning.serviceAccount.create) (not .Values.agent.provisioning.serviceAccount.name) -}}
{{- fail "agent.provisioning.anthropicFederation.enabled=true requires an agent ServiceAccount: set agent.provisioning.serviceAccount.create=true or a non-empty agent.provisioning.serviceAccount.name (federated tokens must not be issued to the namespace default ServiceAccount)." -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
shipwright.validate.reconcileOnUpgrade — the agent.provisioning.reconcileOnUpgrade
guards (check 9 above), split out so templates/agent-reconcile-job.yaml can run just
these on every manifest render without re-running the ingress checks.
*/}}
{{- define "shipwright.validate.reconcileOnUpgrade" -}}
{{- $r := .Values.agent.provisioning.reconcileOnUpgrade -}}
{{- if $r.enabled -}}
{{- if not .Values.agent.provisioning.enabled -}}
{{- fail "agent.provisioning.reconcileOnUpgrade.enabled=true requires agent.provisioning.enabled=true — without provisioning there are no managed agents to reconcile." -}}
{{- end -}}
{{- if or (not $r.adminApiKey.existingSecret) (not $r.adminApiKey.key) -}}
{{- fail "agent.provisioning.reconcileOnUpgrade.enabled=true requires agent.provisioning.reconcileOnUpgrade.adminApiKey.existingSecret and .key (a Secret holding an admin API key with scope '*')." -}}
{{- end -}}
{{- if and .Values.agent.provisioning.anthropicFederation.enabled (eq (.Values.agent.provisioning.anthropicFederation.identityMode | default "shared") "perAgent") (not $r.allowIdentityMoves) -}}
{{- fail "agent.provisioning.reconcileOnUpgrade.enabled=true with agent.provisioning.anthropicFederation.identityMode=perAgent runs a FULL reconcile that moves every existing owned agent onto a per-agent Anthropic identity. Review it first (POST /agents/reconcile?dryRun=true), then set agent.provisioning.reconcileOnUpgrade.allowIdentityMoves=true to acknowledge." -}}
{{- end -}}
{{- end -}}
{{- end -}}
