# Handoff (Step 10)

Mechanics for `skills/dev-task/SKILL.md`.

Build the PATCH body with `jq` so free-text values (skip reason, criterion text) are escaped, then send it in the same single PATCH. No extra call or agent.

- `DOCS_SKIP_REASON`: the skip reason when Step 8.5 did not commit a refresh (from the `AUTO_DOCS_METRICS` block, or `agent_error` when no block parsed). Empty string when the refresh ran; an empty value omits `docsSkipReason`.
- `SPEC_JSON`: the Step 6.5 final per-criterion results as a JSON array, one entry per acceptance criterion, mapped `MET`→`"met"`, `PARTIAL`→`"partial"`, `NOT MET`→`"not_met"`. Build it with `jq` (`jq -n --arg c "$CRITERION" --arg r "$RESULT" '[{criterion:$c,result:$r}]'`, concatenated), never by hand-quoting criterion text. It replaces the stored array wholesale.
- `CI_GATE_RESULT`: a free string from Step 9b, e.g. `passed`, `failed`, or `none` (no CI configured).

- `STAMP_JSON`: the run stamp (`pluginVersion`, and the run's model as `stampModel`, which is separate from the task-tier `model` above). Resolved before the body is built; a failed or empty stamp becomes `{}` and the hand-off goes without it. The store keeps the first stamp.

```bash
STAMP_JSON=$(bun run "${CLAUDE_PLUGIN_ROOT}/scripts/stamp.ts" 2>/dev/null | jq -c '{pluginVersion, stampModel: .model} | with_entries(select(.value != null))' 2>/dev/null)
[ -n "$STAMP_JSON" ] || STAMP_JSON='{}'
BODY=$(jq -n \
  --argjson pr {pr_number} \
  --argjson ciFixAttempts {ci_attempt} \
  --argjson simplifyTotal {simplify_total} \
  --argjson simplifyDry {simplify_dry} \
  --argjson simplifyDeadCode {simplify_dead_code} \
  --argjson simplifyNaming {simplify_naming} \
  --argjson simplifyComplexity {simplify_complexity} \
  --argjson simplifyConsistency {simplify_consistency} \
  --argjson coverageDelta {coverage_delta} \
  --arg model "{EFFECTIVE_MODEL}" \
  --argjson specComplianceResult "$SPEC_JSON" \
  --arg ciGateResult "$CI_GATE_RESULT" \
  --arg docsSkipReason "$DOCS_SKIP_REASON" \
  --argjson stamp "$STAMP_JSON" \
  '{status:"pr_open",pr:$pr,ciFixAttempts:$ciFixAttempts,simplifyTotal:$simplifyTotal,simplifyDry:$simplifyDry,simplifyDeadCode:$simplifyDeadCode,simplifyNaming:$simplifyNaming,simplifyComplexity:$simplifyComplexity,simplifyConsistency:$simplifyConsistency,coverageDelta:$coverageDelta,model:$model,specComplianceResult:$specComplianceResult,ciGateResult:$ciGateResult}
   + (if $docsSkipReason == "" then {} else {docsSkipReason:$docsSkipReason} end) + $stamp')
PATCH_CODE=$(curl -s -o /tmp/task_patch_10a.json -w '%{http_code}' -X PATCH -H "$AUTH" -H "Content-Type: application/json" \
  "$SHIPWRIGHT_TASK_STORE_URL/tasks/{id}" \
  -d "$BODY")
# A store older than the stamp fields rejects them as unknown (400): retry once without the stamp.
if [ "$PATCH_CODE" = 400 ] && grep -qE 'pluginVersion|stampModel' /tmp/task_patch_10a.json; then
  PATCH_CODE=$(curl -s -o /tmp/task_patch_10a.json -w '%{http_code}' -X PATCH -H "$AUTH" -H "Content-Type: application/json" \
    "$SHIPWRIGHT_TASK_STORE_URL/tasks/{id}" \
    -d "$(jq -c 'del(.pluginVersion, .stampModel)' <<<"$BODY")")
fi
```
2xx → print the task and the handoff. Non-2xx → print `⚠ Step 10a PATCH failed with status $PATCH_CODE — handoff aborted.` and
stop; the store would otherwise still show the task unclaimed with an open PR.

Handoff (inside `━` rules): a headline starting `DONE: {id}`, then at most 3 bullets, then the PR link. Risk, breaking
changes (as defined in [breaking-changes.md](../breaking-changes.md)), and follow-ups go in the headline or the first bullets and are never trimmed. Other stats (simplify fixes, CI
attempts, coverage, reqs, docs) are logged and PATCHed, not listed unless notable.
