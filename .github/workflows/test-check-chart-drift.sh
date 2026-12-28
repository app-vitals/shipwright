#!/usr/bin/env bash
#
# .github/workflows/test-check-chart-drift.sh
#
# Unit-tests the logic behind check-chart-drift.yml: the shared
# service_for_tag / values_paths_for_service / highest_semver_tag functions
# (sourced from .github/workflows/lib/chart-tag-utils.sh) plus the
# drift-specific "read pinned tag from values.yaml" and "compute mismatches"
# logic (sourced from .github/workflows/lib/chart-drift-check.sh).
#
# Tests pure bash logic — no GitHub Actions, no network, no yq/python3
# required.
#
# Run: bash .github/workflows/test-check-chart-drift.sh
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

PASS=0
FAIL=0

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

pass() { echo "  PASS: $1"; PASS=$(( PASS + 1 )); }
fail() { echo "  FAIL: $1 — expected '$2', got '$3'"; FAIL=$(( FAIL + 1 )); }

assert_eq() {
  local label="$1" expected="$2" actual="$3"
  if [[ "$expected" == "$actual" ]]; then
    pass "$label"
  else
    fail "$label" "$expected" "$actual"
  fi
}

# ---------------------------------------------------------------------------
# Source the shared libs under test. Sourcing must be side-effect free (no
# assertions run, no top-level `exit`).
# ---------------------------------------------------------------------------

# shellcheck source=lib/chart-tag-utils.sh
source "$SCRIPT_DIR/lib/chart-tag-utils.sh"
# shellcheck source=lib/chart-drift-check.sh
source "$SCRIPT_DIR/lib/chart-drift-check.sh"

# ---------------------------------------------------------------------------
# Test fixtures
# ---------------------------------------------------------------------------

TMPDIR_TEST="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_TEST"' EXIT

# Fixture mirroring the shape of charts/shipwright/values.yaml's five
# image-tag-bearing service blocks (admin, metrics, agent + nested
# provisioning.image, taskStore, chat). With tags overridable per-block so drift/no-drift
# scenarios are easy to construct.
make_values_yaml() {
  local admin_tag="${1:-admin-v1.50.0}"
  local metrics_tag="${2:-metrics-v1.21.0}"
  local agent_tag="${3:-agent-v1.107.0}"
  local agent_prov_tag="${4:-agent-v1.107.0}"
  local task_store_tag="${5:-task-store-v1.28.0}"
  local chat_tag="${6:-1.19.0}"
  local mcp_server_tag="${7:-mcp-server-v0.99.0}"
  local path="$TMPDIR_TEST/values-$$-${RANDOM}.yaml"
  cat > "$path" <<EOF
admin:
  enabled: true
  image:
    repository: ghcr.io/app-vitals/shipwright-admin
    tag: ${admin_tag}
    pullPolicy: ""
  replicas: 1
metrics:
  enabled: true
  image:
    repository: ghcr.io/app-vitals/shipwright-metrics
    tag: ${metrics_tag}
    pullPolicy: ""
agent:
  enabled: true
  image:
    repository: ghcr.io/app-vitals/shipwright-agent
    tag: ${agent_tag}
    pullPolicy: ""
  provisioning:
    enabled: false
    namespace: ""
    image:
      repository: ghcr.io/app-vitals/shipwright-agent
      tag: ${agent_prov_tag}
    replicas: 1
taskStore:
  enabled: false
  image:
    repository: ghcr.io/app-vitals/shipwright-task-store
    tag: ${task_store_tag}
    pullPolicy: ""
chat:
  enabled: false
  image:
    repository: ghcr.io/app-vitals/agent-chat
    tag: ${chat_tag}
    pullPolicy: ""
mcpServer:
  enabled: false
  image:
    repository: ghcr.io/app-vitals/shipwright-mcp-server
    tag: ${mcp_server_tag}
    pullPolicy: ""
EOF
  echo "$path"
}

# ---------------------------------------------------------------------------
# Tests: shared lib (chart-tag-utils.sh) sourced standalone
# ---------------------------------------------------------------------------

echo ""
echo "=== chart-tag-utils.sh: service_for_tag tests ==="

assert_eq "admin-v0.188.0 → admin" "admin" "$(service_for_tag 'admin-v0.188.0')"
assert_eq "metrics-v0.150.0 → metrics" "metrics" "$(service_for_tag 'metrics-v0.150.0')"
assert_eq "agent-v0.172.0 → agent" "agent" "$(service_for_tag 'agent-v0.172.0')"
assert_eq "task-store-v0.86.0 → task-store" "task-store" "$(service_for_tag 'task-store-v0.86.0')"
assert_eq "agent-chat-v0.38.0 → chat" "chat" "$(service_for_tag 'agent-chat-v0.38.0')"
assert_eq "mcp-server-v1.28.0 → mcp-server" "mcp-server" "$(service_for_tag 'mcp-server-v1.28.0')"
assert_eq "legacy chat-v0.38.0 no longer maps to a service" "" "$(service_for_tag 'chat-v0.38.0')"
assert_eq "pin_value_for_tag: agent-chat-v0.38.0 → bare 0.38.0" "0.38.0" "$(pin_value_for_tag 'agent-chat-v0.38.0')"
assert_eq "pin_value_for_tag: other tags unchanged" "admin-v1.50.0" "$(pin_value_for_tag 'admin-v1.50.0')"
assert_eq "unrecognized prefix → empty" "" "$(service_for_tag 'unknown-v1.0.0')"

echo ""
echo "=== chart-tag-utils.sh: values_paths_for_service tests ==="

assert_eq "admin → single path" "admin.image.tag" "$(values_paths_for_service 'admin' | paste -sd, -)"
assert_eq "metrics → single path" "metrics.image.tag" "$(values_paths_for_service 'metrics' | paste -sd, -)"
assert_eq "task-store → taskStore.image.tag" "taskStore.image.tag" "$(values_paths_for_service 'task-store' | paste -sd, -)"
assert_eq "mcp-server → mcpServer.image.tag" "mcpServer.image.tag" "$(values_paths_for_service 'mcp-server' | paste -sd, -)"
assert_eq "chat → single path" "chat.image.tag" "$(values_paths_for_service 'chat' | paste -sd, -)"
assert_eq "agent → dual path (image.tag AND provisioning.image.tag)" \
  "agent.image.tag,agent.provisioning.image.tag" \
  "$(values_paths_for_service 'agent' | paste -sd, -)"

echo ""
echo "=== chart-tag-utils.sh: highest_semver_tag tests ==="

assert_eq "single tag is a no-op" "agent-v1.107.0" "$(highest_semver_tag 'agent-v1.107.0')"
assert_eq "picks higher patch" "admin-v1.50.1" "$(highest_semver_tag 'admin-v1.50.0' 'admin-v1.50.1')"
assert_eq "picks higher patch regardless of arg order" "admin-v1.50.1" "$(highest_semver_tag 'admin-v1.50.1' 'admin-v1.50.0')"
assert_eq "picks higher minor" "metrics-v1.22.0" "$(highest_semver_tag 'metrics-v1.21.9' 'metrics-v1.22.0')"
assert_eq "picks higher major" "agent-chat-v2.0.0" "$(highest_semver_tag 'agent-chat-v1.19.9' 'agent-chat-v2.0.0')"
assert_eq "double-digit patch beats single-digit (not lexicographic)" "agent-v1.107.10" "$(highest_semver_tag 'agent-v1.107.2' 'agent-v1.107.10')"
assert_eq "three-way batch picks the max" "task-store-v1.28.2" "$(highest_semver_tag 'task-store-v1.28.0' 'task-store-v1.28.2' 'task-store-v1.28.1')"

# ---------------------------------------------------------------------------
# Tests: read_pinned_tag (chart-drift-check.sh)
# ---------------------------------------------------------------------------

echo ""
echo "=== read_pinned_tag tests ==="

v1=$(make_values_yaml)
assert_eq "reads admin.image.tag" "admin-v1.50.0" "$(read_pinned_tag "$v1" "admin.image.tag")"
assert_eq "reads metrics.image.tag" "metrics-v1.21.0" "$(read_pinned_tag "$v1" "metrics.image.tag")"
assert_eq "reads agent.image.tag (top-level, not the nested one)" "agent-v1.107.0" "$(read_pinned_tag "$v1" "agent.image.tag")"
assert_eq "reads agent.provisioning.image.tag (nested case)" "agent-v1.107.0" "$(read_pinned_tag "$v1" "agent.provisioning.image.tag")"
assert_eq "reads taskStore.image.tag" "task-store-v1.28.0" "$(read_pinned_tag "$v1" "taskStore.image.tag")"
assert_eq "reads chat.image.tag" "1.19.0" "$(read_pinned_tag "$v1" "chat.image.tag")"

# Distinct values at agent.image.tag vs agent.provisioning.image.tag — proves
# the reader is indentation/path-scoped, not a blind grep for the first "tag:"
# match under an "agent:" heading.
v2=$(make_values_yaml "admin-v1.50.0" "metrics-v1.21.0" "agent-v1.107.0" "agent-v1.99.0")
assert_eq "agent.image.tag independent of provisioning nested tag" "agent-v1.107.0" "$(read_pinned_tag "$v2" "agent.image.tag")"
assert_eq "agent.provisioning.image.tag independent of top-level tag" "agent-v1.99.0" "$(read_pinned_tag "$v2" "agent.provisioning.image.tag")"

# ---------------------------------------------------------------------------
# Tests: compute_drift (chart-drift-check.sh)
# ---------------------------------------------------------------------------

echo ""
echo "=== compute_drift tests: no mismatches ==="

v3=$(make_values_yaml)
LATEST_IN_SYNC="admin=admin-v1.50.0
metrics=metrics-v1.21.0
agent=agent-v1.107.0
task-store=task-store-v1.28.0
chat=agent-chat-v1.19.0
mcp-server=mcp-server-v0.99.0"

MISMATCHES_NONE=$(compute_drift "$v3" "$LATEST_IN_SYNC")
assert_eq "fully in sync → no mismatches" "" "$MISMATCHES_NONE"

echo ""
echo "=== compute_drift tests: single mismatch ==="

v4=$(make_values_yaml "admin-v1.49.0")
LATEST_ADMIN_AHEAD="admin=admin-v1.50.0
metrics=metrics-v1.21.0
agent=agent-v1.107.0
task-store=task-store-v1.28.0
chat=agent-chat-v1.19.0
mcp-server=mcp-server-v0.99.0"

MISMATCHES_ONE=$(compute_drift "$v4" "$LATEST_ADMIN_AHEAD")
assert_eq "one line reported for one mismatch" "1" "$(echo "$MISMATCHES_ONE" | grep -c '^MISMATCH:')"
if echo "$MISMATCHES_ONE" | grep -qF "MISMATCH: service=admin path=admin.image.tag expected=admin-v1.50.0 actual=admin-v1.49.0"; then
  pass "mismatch line has expected format and values"
else
  fail "mismatch line has expected format and values" "MISMATCH: service=admin path=admin.image.tag expected=admin-v1.50.0 actual=admin-v1.49.0" "$MISMATCHES_ONE"
fi

echo ""
echo "=== compute_drift tests: multiple mismatches across multiple services (no fail-fast) ==="

v5=$(make_values_yaml "admin-v1.49.0" "metrics-v1.21.0" "agent-v1.106.0" "agent-v1.106.0" "task-store-v1.27.0")
LATEST_MULTI="admin=admin-v1.50.0
metrics=metrics-v1.21.0
agent=agent-v1.107.0
task-store=task-store-v1.28.0
chat=agent-chat-v1.19.0
mcp-server=mcp-server-v0.99.0"

MISMATCHES_MULTI=$(compute_drift "$v5" "$LATEST_MULTI")
# admin (1) + agent (2 paths) + task-store (1) = 4 mismatch lines; metrics and
# chat stay in sync and must NOT appear.
assert_eq "collects all mismatches, not just the first" "4" "$(echo "$MISMATCHES_MULTI" | grep -c '^MISMATCH:')"

if echo "$MISMATCHES_MULTI" | grep -qF "service=admin path=admin.image.tag expected=admin-v1.50.0 actual=admin-v1.49.0"; then
  pass "multi: admin mismatch present"
else
  fail "multi: admin mismatch present" "admin mismatch line" "$MISMATCHES_MULTI"
fi

if echo "$MISMATCHES_MULTI" | grep -qF "service=agent path=agent.image.tag expected=agent-v1.107.0 actual=agent-v1.106.0"; then
  pass "multi: agent top-level mismatch present"
else
  fail "multi: agent top-level mismatch present" "agent.image.tag mismatch line" "$MISMATCHES_MULTI"
fi

if echo "$MISMATCHES_MULTI" | grep -qF "service=agent path=agent.provisioning.image.tag expected=agent-v1.107.0 actual=agent-v1.106.0"; then
  pass "multi: agent provisioning-nested mismatch present"
else
  fail "multi: agent provisioning-nested mismatch present" "agent.provisioning.image.tag mismatch line" "$MISMATCHES_MULTI"
fi

if echo "$MISMATCHES_MULTI" | grep -qF "service=task-store path=taskStore.image.tag expected=task-store-v1.28.0 actual=task-store-v1.27.0"; then
  pass "multi: task-store mismatch present"
else
  fail "multi: task-store mismatch present" "taskStore.image.tag mismatch line" "$MISMATCHES_MULTI"
fi

if echo "$MISMATCHES_MULTI" | grep -q 'service=metrics'; then
  fail "multi: metrics (in sync) must NOT be reported" "no metrics line" "$MISMATCHES_MULTI"
else
  pass "multi: metrics (in sync) not reported"
fi

if echo "$MISMATCHES_MULTI" | grep -q 'service=chat'; then
  fail "multi: chat (in sync) must NOT be reported" "no chat line" "$MISMATCHES_MULTI"
else
  pass "multi: chat (in sync) not reported"
fi

echo ""
echo "=== compute_drift tests: agent's two paths can drift independently ==="

# Top-level agent.image.tag matches latest but the nested provisioning tag
# lags — must report exactly the provisioning path, not the top-level one.
v6=$(make_values_yaml "admin-v1.50.0" "metrics-v1.21.0" "agent-v1.107.0" "agent-v1.106.0")
LATEST_AGENT_ONLY="admin=admin-v1.50.0
metrics=metrics-v1.21.0
agent=agent-v1.107.0
task-store=task-store-v1.28.0
chat=agent-chat-v1.19.0
mcp-server=mcp-server-v0.99.0"

MISMATCHES_AGENT=$(compute_drift "$v6" "$LATEST_AGENT_ONLY")
assert_eq "only the nested provisioning path is reported" "1" "$(echo "$MISMATCHES_AGENT" | grep -c '^MISMATCH:')"
if echo "$MISMATCHES_AGENT" | grep -qF "service=agent path=agent.provisioning.image.tag expected=agent-v1.107.0 actual=agent-v1.106.0"; then
  pass "nested provisioning mismatch correctly isolated from top-level"
else
  fail "nested provisioning mismatch correctly isolated from top-level" "provisioning-only mismatch" "$MISMATCHES_AGENT"
fi

echo ""
echo "=== compute_drift tests: mcp-server pin ==="

v_mcp=$(make_values_yaml "" "" "" "" "" "" "mcp-server-v0.98.0")
MISMATCHES_MCP=$(compute_drift "$v_mcp" "$LATEST_IN_SYNC")
assert_eq "stale mcp-server pin → exactly one mismatch" "1" "$(echo "$MISMATCHES_MCP" | grep -c '^MISMATCH:')"
if echo "$MISMATCHES_MCP" | grep -qF "MISMATCH: service=mcp-server path=mcpServer.image.tag expected=mcp-server-v0.99.0 actual=mcp-server-v0.98.0"; then
  pass "mcp-server mismatch reports tag values"
else
  fail "mcp-server mismatch reports tag values" "MISMATCH: service=mcp-server path=mcpServer.image.tag expected=mcp-server-v0.99.0 actual=mcp-server-v0.98.0" "$MISMATCHES_MCP"
fi

echo ""
echo "=== compute_drift tests: chat compares the bare image tag ==="

v7=$(make_values_yaml "admin-v1.50.0" "metrics-v1.21.0" "agent-v1.107.0" "agent-v1.107.0" "task-store-v1.28.0" "1.18.0")
MISMATCHES_CHAT=$(compute_drift "$v7" "$LATEST_IN_SYNC")
assert_eq "chat pin behind the platform version → exactly one chat mismatch" "1" "$(echo "$MISMATCHES_CHAT" | grep -c '^MISMATCH:')"
if echo "$MISMATCHES_CHAT" | grep -qF "MISMATCH: service=chat path=chat.image.tag expected=1.19.0 actual=1.18.0"; then
  pass "chat mismatch reports bare expected tag"
else
  fail "chat mismatch reports bare expected tag" "MISMATCH: service=chat path=chat.image.tag expected=1.19.0 actual=1.18.0" "$MISMATCHES_CHAT"
fi

# ---------------------------------------------------------------------------
# Tests: highest_semver_tag drives "latest tag" selection from a git-tag list
# (mirrors how the workflow step will pick the winner among `git tag -l`
# output for a given service prefix before calling compute_drift).
# ---------------------------------------------------------------------------

echo ""
echo "=== git-tag-derived latest tag tests ==="

GIT_TEST_DIR="$TMPDIR_TEST/git-tags-test"
mkdir -p "$GIT_TEST_DIR"
(
  cd "$GIT_TEST_DIR"
  git init -q
  git config user.email "test@test.com"
  git config user.name "test"
  echo hi > README.md
  git add -A
  git commit -q -m "init"
  git tag admin-v1.50.0
  git tag admin-v1.50.2
  git tag admin-v1.50.1
  git tag metrics-v1.21.0
)

ADMIN_TAGS=$(cd "$GIT_TEST_DIR" && git tag -l 'admin-v*')
LATEST_ADMIN=$(highest_semver_tag $ADMIN_TAGS)
assert_eq "highest_semver_tag picks v1.50.2 among 3 git tags" "admin-v1.50.2" "$LATEST_ADMIN"

METRICS_TAGS=$(cd "$GIT_TEST_DIR" && git tag -l 'metrics-v*')
LATEST_METRICS=$(highest_semver_tag $METRICS_TAGS)
assert_eq "highest_semver_tag single-tag case from git" "metrics-v1.21.0" "$LATEST_METRICS"

echo ""
echo "=== latest_tag_for_service tests ==="

assert_eq "git-tagged service → highest semver tag" "admin-v1.50.2" "$(cd "$GIT_TEST_DIR" && latest_tag_for_service admin)"
assert_eq "git-tagged service with no tags → empty" "" "$(cd "$GIT_TEST_DIR" && latest_tag_for_service task-store)"
assert_eq "chat with no agent/Dockerfile → empty (skipped, not flagged)" "" "$(cd "$GIT_TEST_DIR" && latest_tag_for_service chat)"

mkdir -p "$GIT_TEST_DIR/agent"
printf '# header\nARG PLATFORM_VERSION=0.7.1\nFROM ghcr.io/app-vitals/agent:${PLATFORM_VERSION}\n' > "$GIT_TEST_DIR/agent/Dockerfile"
assert_eq "chat follows PLATFORM_VERSION in agent/Dockerfile" "agent-chat-v0.7.1" "$(cd "$GIT_TEST_DIR" && latest_tag_for_service chat)"
# A chat-v* git tag (the retired build-chat.yml tags) must not influence it.
(cd "$GIT_TEST_DIR" && git tag chat-v9.9.9)
assert_eq "retired chat-v* git tags are ignored" "agent-chat-v0.7.1" "$(cd "$GIT_TEST_DIR" && latest_tag_for_service chat)"

# ---------------------------------------------------------------------------
# Library chart pin drift (CHM-3.5): the agent-platform pin in Chart.yaml /
# Chart.lock must not trail the latest version published in the library's
# Helm repo index.
# ---------------------------------------------------------------------------

# shellcheck source=lib/library-pin.sh
source "$SCRIPT_DIR/lib/library-pin.sh"

echo ""
echo "=== library chart pin drift tests ==="

LIB_DIR="$TMPDIR_TEST/library"
mkdir -p "$LIB_DIR"
write_lib_fixtures() {
  local chart_pin="$1" lock_pin="$2"
  cat > "$LIB_DIR/Chart.yaml" <<EOF
version: 1.30.0
dependencies:
  - name: agent-platform
    version: "${chart_pin}"
    repository: https://app-vitals.github.io/agent
  - name: postgresql
    version: "18.12.4"
    repository: oci://ghcr.io/app-vitals/mirror/bitnamicharts
EOF
  cat > "$LIB_DIR/Chart.lock" <<EOF
dependencies:
- name: agent-platform
  repository: https://app-vitals.github.io/agent
  version: ${lock_pin}
- name: postgresql
  version: 18.12.4
digest: sha256:abc
EOF
}
cat > "$LIB_DIR/index.yaml" <<'EOF'
apiVersion: v1
entries:
  agent-platform:
  - apiVersion: v2
    created: "2026-10-27T00:00:00Z"
    name: agent-platform
    type: library
    urls:
    - https://app-vitals.github.io/agent/agent-platform-0.10.0.tgz
    version: 0.10.0
  - apiVersion: v2
    name: agent-platform
    version: 0.9.2
  - apiVersion: v2
    name: agent-platform
    version: 0.3.0
  other-chart:
  - apiVersion: v2
    name: other-chart
    version: 9.9.9
generated: "2026-10-27T00:00:00Z"
EOF

write_lib_fixtures 0.3.0 0.3.0
assert_eq "library_pin_from_chart reads the agent-platform pin" "0.3.0" "$(library_pin_from_chart "$LIB_DIR/Chart.yaml")"
assert_eq "library_pin_from_lock reads the agent-platform pin" "0.3.0" "$(library_pin_from_lock "$LIB_DIR/Chart.lock")"
assert_eq "latest_library_version picks the highest semver (0.10.0 > 0.9.2), ignoring other charts" "0.10.0" "$(latest_library_version "$LIB_DIR/index.yaml")"

OUT=$(compute_library_drift "$LIB_DIR/Chart.yaml" "$LIB_DIR/Chart.lock" "$LIB_DIR/index.yaml")
assert_eq "stale pin (0.3.0 vs 0.10.0) is reported" "MISMATCH: library=agent-platform path=Chart.yaml expected=0.10.0 actual=0.3.0
MISMATCH: library=agent-platform path=Chart.lock expected=0.10.0 actual=0.3.0" "$OUT"

write_lib_fixtures 0.10.0 0.10.0
assert_eq "pin equal to latest published → no drift" "" "$(compute_library_drift "$LIB_DIR/Chart.yaml" "$LIB_DIR/Chart.lock" "$LIB_DIR/index.yaml")"

write_lib_fixtures 0.10.0 0.9.2
assert_eq "Chart.lock behind latest is reported" "MISMATCH: library=agent-platform path=Chart.lock expected=0.10.0 actual=0.9.2" "$(compute_library_drift "$LIB_DIR/Chart.yaml" "$LIB_DIR/Chart.lock" "$LIB_DIR/index.yaml")"

write_lib_fixtures 0.11.0 0.11.0
assert_eq "pin ahead of latest published (index lag) is not drift" "" "$(compute_library_drift "$LIB_DIR/Chart.yaml" "$LIB_DIR/Chart.lock" "$LIB_DIR/index.yaml")"

# An index with no agent-platform entries must fail loudly, not pass silently.
printf 'apiVersion: v1\nentries:\n  other-chart:\n  - version: 1.0.0\n' > "$LIB_DIR/empty-index.yaml"
write_lib_fixtures 0.3.0 0.3.0
if compute_library_drift "$LIB_DIR/Chart.yaml" "$LIB_DIR/Chart.lock" "$LIB_DIR/empty-index.yaml" >/dev/null 2>&1; then
  fail "index without agent-platform versions fails" "non-zero exit" "exit 0"
else
  pass "index without agent-platform versions fails"
fi
if compute_library_drift "$LIB_DIR/Chart.yaml" "$LIB_DIR/Chart.lock" "$LIB_DIR/does-not-exist.yaml" >/dev/null 2>&1; then
  fail "missing index file fails" "non-zero exit" "exit 0"
else
  pass "missing index file fails"
fi

# ---------------------------------------------------------------------------
# Tests: published-chart drift (ADR 0001): pins come from the newest package
# on Pages, not from committed values.yaml; every published version since the
# tag scheme began must have a chart-<version> tag.
# ---------------------------------------------------------------------------

echo ""
echo "=== published chart index tests ==="

CIDX="$SCRIPT_DIR/fixtures/chart-index.yaml"
assert_eq "latest_chart_version picks the highest semver (1.32.304 > 1.32.9)" "1.32.304" "$(latest_chart_version "$CIDX")"
assert_eq "latest_chart_version on a missing index prints nothing" "" "$(latest_chart_version "$TMPDIR_TEST/none.yaml")"

# A published package's values.yaml is what the drift check compares.
PUB=$(make_values_yaml "admin-v1.49.0")
assert_eq "published pins behind the latest tags are drift" \
  "MISMATCH: service=admin path=admin.image.tag expected=admin-v1.50.0 actual=admin-v1.49.0" \
  "$(compute_drift "$PUB" "admin=admin-v1.50.0")"

echo ""
echo "=== versions_missing_chart_tag tests ==="

TAGREPO="$TMPDIR_TEST/tagrepo"
git init -q "$TAGREPO"
(cd "$TAGREPO" && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m i)
assert_eq "untagged version above the floor is reported" "1.32.304" \
  "$(cd "$TAGREPO" && versions_missing_chart_tag "$CIDX" 1.32.9)"
(cd "$TAGREPO" && git tag chart-1.32.304)
assert_eq "tagged versions are not reported" "" \
  "$(cd "$TAGREPO" && versions_missing_chart_tag "$CIDX" 1.32.9)"
assert_eq "versions at or below the floor predate the tag scheme" "" \
  "$(cd "$TAGREPO" && git tag -d chart-1.32.304 >/dev/null && versions_missing_chart_tag "$CIDX" 1.32.304)"
if (cd "$TAGREPO" && versions_missing_chart_tag "$TMPDIR_TEST/none.yaml" 1.32.9) >/dev/null 2>&1; then
  fail "unreadable index fails" "non-zero exit" "exit 0"
else
  pass "unreadable index fails"
fi

echo "=== PAGES_URL redirect-following tests ==="

DRIFT_WF="$SCRIPT_DIR/check-chart-drift.yml"
PAGES_CURLS="$(grep -E 'curl .*\$\{PAGES_URL\}' "$DRIFT_WF" || true)"
PAGES_CURLS_TOTAL="$(printf '%s\n' "$PAGES_CURLS" | grep -c 'curl' || true)"
PAGES_CURLS_WITH_L="$(printf '%s\n' "$PAGES_CURLS" | grep -cE 'curl -[a-zA-Z]*L' || true)"
assert_eq "check-chart-drift.yml has three PAGES_URL curl calls" "3" "$PAGES_CURLS_TOTAL"
assert_eq "every PAGES_URL curl follows redirects (-L)" "$PAGES_CURLS_TOTAL" "$PAGES_CURLS_WITH_L"

# ---------------------------------------------------------------------------
# Results
# ---------------------------------------------------------------------------

echo ""
echo "================================"
echo "Results: ${PASS} passed, ${FAIL} failed"
echo "================================"

if [[ $FAIL -gt 0 ]]; then
  exit 1
fi
