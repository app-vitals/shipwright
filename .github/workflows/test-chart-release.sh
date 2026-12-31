#!/usr/bin/env bash
#
# .github/workflows/test-chart-release.sh
#
# Tests lib/chart-release.sh (version derivation, pin stamping, no-op guard,
# release record, the idempotent chart-<version> tag and the recovery of
# every untagged published version) used by
# chart-release.yml. Pure bash + git + tar; no network.
#
# Run: bash .github/workflows/test-chart-release.sh
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PASS=0
FAIL=0
pass() { echo "  PASS: $1"; PASS=$(( PASS + 1 )); }
fail() { echo "  FAIL: $1 — expected '$2', got '$3'"; FAIL=$(( FAIL + 1 )); }
assert_eq() {
  if [[ "$2" == "$3" ]]; then pass "$1"; else fail "$1" "$2" "$3"; fi
}
assert_fails() {  # assert_fails <label> <cmd...>
  local label="$1"; shift
  if "$@" >/dev/null 2>&1; then fail "$label" "non-zero exit" "exit 0"; else pass "$label"; fi
}

# shellcheck source=lib/chart-tag-utils.sh
source "$SCRIPT_DIR/lib/chart-tag-utils.sh"
# shellcheck source=lib/library-pin.sh
source "$SCRIPT_DIR/lib/library-pin.sh"
# shellcheck source=lib/chart-drift-check.sh
source "$SCRIPT_DIR/lib/chart-drift-check.sh"
# shellcheck source=lib/chart-release.sh
source "$SCRIPT_DIR/lib/chart-release.sh"

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
INDEX="$SCRIPT_DIR/fixtures/chart-index.yaml"

make_chart_yaml() {  # make_chart_yaml <version> -> path
  local p="$T/Chart-$1-$RANDOM.yaml"
  cat > "$p" <<EOY
apiVersion: v2
name: shipwright
type: application
version: $1
appVersion: "0.1.0"
annotations:
  licenses: MIT
  artifacthub.io/changes: |
    - kind: changed
      description: "old"
dependencies:
  - name: agent-platform
    version: "0.9.0"
    repository: https://app-vitals.github.io/agent
EOY
  echo "$p"
}

make_values_yaml() {
  local p="$T/values-$RANDOM.yaml"
  cat > "$p" <<'EOY'
admin:
  image:
    repository: ghcr.io/app-vitals/shipwright-admin
    tag: admin-v0.0.1
metrics:
  image:
    tag: metrics-v0.0.1
agent:
  image:
    tag: agent-v0.0.1
  provisioning:
    image:
      tag: agent-v0.0.1
taskStore:
  image:
    tag: task-store-v0.0.1
chat:
  image:
    tag: 0.0.1
mcpServer:
  image:
    tag: mcp-server-v0.0.1
EOY
  echo "$p"
}

echo "=== max_patch_from_index ==="
assert_eq "highest patch for 1.32 (numeric, not lexical)" "304" "$(max_patch_from_index "$INDEX" 1.32)"
assert_eq "highest patch for 1.31" "77" "$(max_patch_from_index "$INDEX" 1.31)"
assert_eq "nothing published for 1.33" "" "$(max_patch_from_index "$INDEX" 1.33)"
assert_fails "missing index fails" max_patch_from_index "$T/nope.yaml" 1.32
printf 'garbage\n' > "$T/bad.yaml"
assert_fails "index without entries: fails" max_patch_from_index "$T/bad.yaml" 1.32

echo "=== derive_chart_version ==="
assert_eq "next patch after published latest" "1.32.305" "$(derive_chart_version "$(make_chart_yaml 1.32.0)" "$INDEX")"
assert_eq "floor above published starts at .0" "1.33.0" "$(derive_chart_version "$(make_chart_yaml 1.33.0)" "$INDEX")"
assert_eq "floor patch is ignored" "1.32.305" "$(derive_chart_version "$(make_chart_yaml 1.32.7)" "$INDEX")"
assert_fails "unreadable index never falls back to the floor" derive_chart_version "$(make_chart_yaml 1.32.0)" "$T/nope.yaml"

echo "=== derive_chart_version cross-checks chart-* tags ==="
R="$T/repo"; git init -q "$R"
( cd "$R" && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init \
  && git tag chart-1.32.310 && git tag chart-1.32.99 && git tag chart-1.40.2 )
assert_eq "tag newer than index wins" "1.32.311" "$(cd "$R" && derive_chart_version "$(make_chart_yaml 1.32.0)" "$INDEX")"
assert_eq "tag-only line (index has none)" "1.40.3" "$(cd "$R" && derive_chart_version "$(make_chart_yaml 1.40.0)" "$INDEX")"

echo "=== stamp_pins ==="
S="$T/stamp"; mkdir -p "$S/agent"
printf 'ARG PLATFORM_VERSION=1.19.0\n' > "$S/agent/Dockerfile"
( cd "$S" && git init -q . && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m i \
  && git tag admin-v1.1.0 && git tag admin-v1.10.0 && git tag admin-v1.2.0 \
  && git tag agent-v2.0.0 && git tag task-store-v3.1.0 \
  && git tag mcp-server-v0.9.0 && git tag mcp-server-v0.10.0 )
V="$(make_values_yaml)"
PINS=$(cd "$S" && stamp_pins "$V" 2>"$T/stamp.err")
assert_eq "admin pinned to highest semver tag" "admin-v1.10.0" "$(read_pinned_tag "$V" admin.image.tag)"
assert_eq "agent top-level pin" "agent-v2.0.0" "$(read_pinned_tag "$V" agent.image.tag)"
assert_eq "agent provisioning pin" "agent-v2.0.0" "$(read_pinned_tag "$V" agent.provisioning.image.tag)"
assert_eq "task-store pin" "task-store-v3.1.0" "$(read_pinned_tag "$V" taskStore.image.tag)"
assert_eq "chat pin is the bare platform version" "1.19.0" "$(read_pinned_tag "$V" chat.image.tag)"
assert_eq "mcp-server pinned to highest semver tag" "mcp-server-v0.10.0" "$(read_pinned_tag "$V" mcpServer.image.tag)"
assert_eq "service with no tag is left unchanged" "metrics-v0.0.1" "$(read_pinned_tag "$V" metrics.image.tag)"
assert_eq "missing tag warns" "1" "$(grep -c 'metrics' "$T/stamp.err")"
assert_eq "pin record lists stamped services" "admin=admin-v1.10.0,agent=agent-v2.0.0,chat=agent-chat-v1.19.0,mcp-server=mcp-server-v0.10.0,task-store=task-store-v3.1.0" "$(echo "$PINS" | paste -sd, -)"

echo "=== stamp_chart_yaml ==="
C="$(make_chart_yaml 1.32.0)"
stamp_chart_yaml "$C" 1.32.305 "$(echo "$PINS" | paste -sd, -)"
assert_eq "version stamped" "1.32.305" "$(sed -n 's/^version: //p' "$C")"
assert_eq "old annotation replaced" "0" "$(grep -c '"old"' "$C")"
assert_eq "annotation names the pins" "1" "$(grep -c 'admin-v1.10.0' "$C")"
assert_eq "dependencies preserved" "1" "$(grep -c '^dependencies:' "$C")"

echo "=== chart_packages_equivalent ==="
mkpkg() {  # mkpkg <out.tgz> <version> <values-content> <annotation>
  local d="$T/pkg-$RANDOM/shipwright"; mkdir -p "$d"
  printf 'name: shipwright\nversion: %s\nannotations:\n  licenses: MIT\n  artifacthub.io/changes: |\n    - kind: changed\n      description: "%s"\ndependencies: []\n' "$2" "$4" > "$d/Chart.yaml"
  printf '%s\n' "$3" > "$d/values.yaml"
  tar -czf "$1" -C "$(dirname "$d")" shipwright
}
mkpkg "$T/a.tgz" 1.32.304 "tag: a" "one"
mkpkg "$T/b.tgz" 1.32.305 "tag: a" "two"
mkpkg "$T/c.tgz" 1.32.305 "tag: b" "two"
if chart_packages_equivalent "$T/a.tgz" "$T/b.tgz"; then pass "differs only in version/annotation -> equivalent"; else fail "version/annotation only" equivalent different; fi
if chart_packages_equivalent "$T/a.tgz" "$T/c.tgz"; then fail "values change detected" different equivalent; else pass "values change -> not equivalent"; fi

echo "=== release_record ==="
REC=$(release_record 1.32.305 abc123 "admin=admin-v1.10.0" "0.9.0" "https://x/run/1")
assert_eq "record has version" "1" "$(echo "$REC" | grep -c '^Chart: 1.32.305$')"
assert_eq "record has source sha" "1" "$(echo "$REC" | grep -c '^Source-Commit: abc123$')"
assert_eq "record has pin" "1" "$(echo "$REC" | grep -c '^Pin: admin=admin-v1.10.0$')"
assert_eq "record has library pin" "1" "$(echo "$REC" | grep -c '^Library: agent-platform 0.9.0$')"
assert_eq "record has run url" "1" "$(echo "$REC" | grep -c '^Run: https://x/run/1$')"

echo "=== recorded_release / record_field (tag recovery from the gh-pages commit) ==="
GP="$T/ghpages"; git init -q "$GP"
REC1=$(release_record 1.32.305 abc123 "admin=admin-v1.10.0" "0.9.0" "https://x/run/1")
( cd "$GP" && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m "chart: publish shipwright 1.32.304" \
  && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m "chart: publish shipwright 1.32.305" -m "$REC1" )
assert_eq "recorded_release finds the record by version" "abc123" "$(record_field "$(recorded_release "$GP" 1.32.305)" Source-Commit)"
assert_eq "legacy publish commit has no record" "" "$(recorded_release "$GP" 1.32.304)"
assert_eq "1.32.30 does not match 1.32.305" "" "$(recorded_release "$GP" 1.32.30)"
assert_eq "1.32.3050 does not match 1.32.305" "" "$(recorded_release "$GP" 1.32.3050)"

echo "=== publish_chart_tag (idempotent, never moves a tag) ==="
BARE="$T/origin.git"; git init -q --bare "$BARE"
W="$T/work"; git clone -q "$BARE" "$W" 2>/dev/null
( cd "$W" && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m one \
  && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m two )
SHA1=$(git -C "$W" rev-parse HEAD~1); SHA2=$(git -C "$W" rev-parse HEAD)
export SHIPWRIGHT_SIGNED_COMMITS=off  # local git push wrapper opt-out; no effect in CI
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
echo "Chart: 1.32.305" > "$T/msg"
( cd "$W" && publish_chart_tag 1.32.305 "$SHA2" "$T/msg" origin ) >/dev/null
assert_eq "tag pushed to remote" "1" "$(git -C "$BARE" tag -l chart-1.32.305 | wc -l | tr -d ' ')"
assert_eq "tag is annotated" "tag" "$(git -C "$BARE" cat-file -t refs/tags/chart-1.32.305)"
assert_eq "tag targets the source commit" "$SHA2" "$(git -C "$BARE" rev-parse 'chart-1.32.305^{commit}')"
assert_eq "tag message is the release record" "Chart: 1.32.305" "$(git -C "$BARE" tag -l --format='%(contents:subject)' chart-1.32.305)"
TAGOBJ=$(git -C "$BARE" rev-parse chart-1.32.305)
( cd "$W" && publish_chart_tag 1.32.305 "$SHA2" "$T/msg" origin ) >/dev/null
assert_eq "re-run with same sha exits 0" "0" "$?"
assert_eq "re-run does not duplicate or move the tag" "$TAGOBJ" "$(git -C "$BARE" rev-parse chart-1.32.305)"
# Fresh clone (tag only on remote) re-run is also a no-op.
W2="$T/work2"; git clone -q "$BARE" "$W2" 2>/dev/null
( cd "$W2" && publish_chart_tag 1.32.305 "$SHA2" "$T/msg" origin ) >/dev/null
assert_eq "re-run from a clone without the tag locally exits 0" "0" "$?"
if ( cd "$W" && publish_chart_tag 1.32.305 "$SHA1" "$T/msg" origin ) >/dev/null 2>&1; then
  fail "different sha must fail" "non-zero exit" "exit 0"
else
  pass "different sha fails"
fi
assert_eq "tag not moved after conflicting run" "$TAGOBJ" "$(git -C "$BARE" rev-parse chart-1.32.305)"
# Locally missing, remote present at same sha: tag exists only remotely.
( cd "$W" && git tag -d chart-1.32.305 >/dev/null && publish_chart_tag 1.32.305 "$SHA2" "$T/msg" origin ) >/dev/null
assert_eq "local tag missing but remote same sha: exits 0, remote unchanged" "$TAGOBJ" "$(git -C "$BARE" rev-parse chart-1.32.305)"

echo "=== tag_missing_chart_versions (recovers every untagged published version) ==="
# Run A published 1.32.307 but failed before tagging; run B then published
# 1.32.308. B must tag 307 as well as 308.
SHA3=$( cd "$W" && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m three && git rev-parse HEAD )
( cd "$W" && git push -q origin HEAD:refs/heads/main 2>/dev/null )
GP2="$T/ghpages2"; git init -q "$GP2"
{
  printf 'apiVersion: v1\nentries:\n  shipwright:\n'
  for v in 1.32.300 1.32.306 1.32.307 1.32.308 1.32.309; do
    printf '  - name: shipwright\n    version: %s\n' "$v"
  done
  printf 'generated: "2026-11-19T00:00:00Z"\n'
} > "$GP2/index.yaml"
( cd "$GP2" \
  && git commit -q --allow-empty -m "chart: publish shipwright 1.32.306" \
  && git commit -q --allow-empty -m "chart: publish shipwright 1.32.307" -m "$(release_record 1.32.307 "$SHA1" "" 0.9.0 r/7)" \
  && git commit -q --allow-empty -m "chart: publish shipwright 1.32.308" -m "$(release_record 1.32.308 "$SHA3" "" 0.9.0 r/8)" \
  && git commit -q --allow-empty -m "chart: publish shipwright 1.32.309" )
OUT=$( cd "$W" && tag_missing_chart_versions "$GP2" 1.32.306 origin 2>&1 ); RC=$?
assert_eq "recovery run exits 0" "0" "$RC"
assert_eq "earlier untagged version (run A) is tagged" "$SHA1" "$(git -C "$BARE" rev-parse 'chart-1.32.307^{commit}' 2>/dev/null)"
assert_eq "current version (run B) is tagged" "$SHA3" "$(git -C "$BARE" rev-parse 'chart-1.32.308^{commit}' 2>/dev/null)"
assert_eq "recovered tag message is its own release record" "1" "$(git -C "$BARE" tag -l --format='%(contents)' chart-1.32.307 | grep -c "^Source-Commit: ${SHA1}$")"
assert_eq "version without a record is skipped" "0" "$(git -C "$BARE" tag -l chart-1.32.309 | wc -l | tr -d ' ')"
assert_eq "skip is reported" "1" "$(echo "$OUT" | grep -c 'No release record for 1.32.309')"
assert_eq "floor and older versions are never tagged" "0" "$(git -C "$BARE" tag -l chart-1.32.306 chart-1.32.300 | wc -l | tr -d ' ')"
T307=$(git -C "$BARE" rev-parse chart-1.32.307)
( cd "$W" && tag_missing_chart_versions "$GP2" 1.32.306 origin ) >/dev/null 2>&1
assert_eq "second run is a no-op (exit 0)" "0" "$?"
assert_eq "second run does not move a recovered tag" "$T307" "$(git -C "$BARE" rev-parse chart-1.32.307)"
# A record whose tag already exists remotely at another SHA fails the run,
# but every other missing version is still tagged.
( cd "$W" && git tag -d chart-1.32.307 >/dev/null )
git -C "$BARE" tag -d chart-1.32.307 >/dev/null
git -C "$BARE" tag chart-1.32.307 "$SHA2"
( cd "$W" && git tag -d chart-1.32.308 >/dev/null )
git -C "$BARE" tag -d chart-1.32.308 >/dev/null
assert_fails "a tag that would move fails the run" bash -c "cd '$W' && source '$SCRIPT_DIR/lib/chart-tag-utils.sh' && source '$SCRIPT_DIR/lib/chart-drift-check.sh' && source '$SCRIPT_DIR/lib/chart-release.sh' && tag_missing_chart_versions '$GP2' 1.32.306 origin"
assert_eq "conflicting tag is not moved" "$SHA2" "$(git -C "$BARE" rev-parse 'chart-1.32.307^{commit}')"
assert_eq "other missing versions are still tagged after a failure" "$SHA3" "$(git -C "$BARE" rev-parse 'chart-1.32.308^{commit}' 2>/dev/null)"
assert_fails "unreadable gh-pages index fails" tag_missing_chart_versions "$T/nope" 1.32.306 origin

# --- retention (gh-pages size limit) -----------------------------------------
echo "=== select_versions_to_keep / prune_chart_site (retention) ==="
make_index() {  # make_index <file> <patch-count>: shipwright 1.32.0..N-1, newest first
  local f="$1" n="$2" i
  { echo "apiVersion: v1"; echo "entries:"; echo "  shipwright:"
    for ((i = n - 1; i >= 0; i--)); do
      printf '  - apiVersion: v2\n    dependencies:\n    - name: agent-platform\n      version: 0.9.0\n    name: shipwright\n    urls:\n    - https://app-vitals.github.io/shipwright/shipwright-1.32.%d.tgz\n    version: 1.32.%d\n' "$i" "$i"
    done
    echo "generated: \"2026-12-01T00:00:00Z\""; } > "$f"
}
RI="$T/ret-index.yaml"; make_index "$RI" 12
assert_eq "keeps the newest N, newest first (numeric sort, not lexical)" "1.32.11 1.32.10 1.32.9" "$(select_versions_to_keep "$RI" 3 | paste -sd' ' -)"
assert_eq "a pinned older version is kept alongside the newest N" "1.32.11 1.32.10 1.32.2" "$(select_versions_to_keep "$RI" 2 1.32.2 | paste -sd' ' -)"
assert_eq "an unpublished pin is ignored" "1.32.11 1.32.10" "$(select_versions_to_keep "$RI" 2 9.9.9 | paste -sd' ' -)"
assert_eq "keep larger than the index keeps everything" "13" "$(( $(select_versions_to_keep "$INDEX" 50 | wc -l) + 10 ))"
assert_eq "fixture: legacy release-asset entry is dropped only when over retention" "1.32.304 1.32.9" "$(select_versions_to_keep "$INDEX" 2 | paste -sd' ' -)"
assert_fails "keep-count must be a positive integer" select_versions_to_keep "$RI" 0
assert_fails "unreadable index fails" select_versions_to_keep "$T/nope.yaml" 3
printf '# comment\n1.32.2  # inline\n\n 1.32.5\n' > "$T/pins.txt"
assert_eq "read_retention_pins strips comments and blanks" "1.32.2 1.32.5" "$(read_retention_pins "$T/pins.txt" | paste -sd' ' -)"
assert_eq "read_retention_pins on a missing file is empty" "" "$(read_retention_pins "$T/none.txt")"

SITE="$T/site"; mkdir -p "$SITE"; make_index "$SITE/index.yaml" 12
for i in $(seq 0 11) 20; do echo x > "$SITE/shipwright-1.32.$i.tgz"; done   # 1.32.20 = new, not yet indexed
echo keep > "$SITE/other-0.1.0.tgz"; echo page > "$SITE/index.html"
prune_chart_site "$SITE" 3 1.32.20 1.32.2 >/dev/null
assert_eq "prune keeps the newest 3 (incl. the new version) + pin on disk" "1.32.2 1.32.10 1.32.11 1.32.20" "$(cd "$SITE" && ls shipwright-*.tgz | sed 's/shipwright-//; s/\.tgz//' | sort -V | paste -sd' ' -)"
assert_eq "prune leaves unrelated files alone" "yes" "$([ -f "$SITE/other-0.1.0.tgz" ] && [ -f "$SITE/index.html" ] && echo yes)"
assert_eq "index lists exactly the kept indexed packages, newest first" "1.32.11 1.32.10 1.32.2" "$(_index_versions "$SITE/index.yaml" | paste -sd' ' -)"
assert_eq "index keeps whole entries (dependency version lines intact)" "3" "$(grep -c '^      version: 0.9.0' "$SITE/index.yaml")"
assert_eq "index keeps the generated trailer" "1" "$(grep -c '^generated:' "$SITE/index.yaml")"
LEG="$T/leg"; mkdir -p "$LEG"; cp "$INDEX" "$LEG/index.yaml"
prune_chart_site "$LEG" 200 >/dev/null
assert_eq "a legacy entry with no local .tgz is kept inside the window" "1.32.304 1.32.9 1.31.77" "$(_index_versions "$LEG/index.yaml" | paste -sd' ' -)"
BIG="$T/big"; mkdir -p "$BIG"; make_index "$BIG/index.yaml" 260
for i in $(seq 0 259); do : > "$BIG/shipwright-1.32.$i.tgz"; done
prune_chart_site "$BIG" 200 >/dev/null
assert_eq "260 versions prune to 200 packages" "200" "$(ls "$BIG"/shipwright-*.tgz | wc -l | tr -d ' ')"
assert_eq "260 versions prune to 200 index entries" "200" "$(_index_versions "$BIG/index.yaml" | wc -l | tr -d ' ')"
assert_eq "newest version survives, oldest is gone" "1.32.259 1.32.60" "$(_index_versions "$BIG/index.yaml" | sed -n '1p;$p' | paste -sd' ' -)"

echo "=== wait_for_live_index ==="
printf 'entries:\n  shipwright:\n  - name: shipwright\n    version: 1.32.7\n' > "$T/live.yaml"
assert_eq "returns 0 when the live index lists the version" "0" "$(wait_for_live_index "file://$T/live.yaml" 1.32.7 1 0 >/dev/null 2>&1; echo $?)"
assert_fails "fails when the live index never lists the version" wait_for_live_index "file://$T/live.yaml" 1.32.8 2 0
assert_fails "fails when the live index is unreachable" wait_for_live_index "file://$T/missing.yaml" 1.32.7 1 0
# A large index with the match near the top: a `curl | grep -q` pipe exits 23
# (SIGPIPE) under pipefail once grep stops reading, so this guards the capture.
{ printf 'entries:\n  shipwright:\n  - name: shipwright\n    version: 1.32.999\n'
  for i in $(seq 0 100000); do printf '  - name: shipwright\n    version: 1.31.%d\n    digest: %064d\n' "$i" "$i"; done
} > "$T/live-big.yaml"
assert_eq "returns 0 for a large index listing the version first" "0" "$(wait_for_live_index "file://$T/live-big.yaml" 1.32.999 1 0 >/dev/null 2>&1; echo $?)"

# Live index behind a 301 (PAGES_URL now redirects to the custom domain).
RD="$T/redirect"; mkdir -p "$RD"
cp "$T/live.yaml" "$RD/new-index.yaml"
cat > "$RD/server.py" <<'PY'
import http.server, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/old/index.yaml":
            self.send_response(301); self.send_header("Location", "/new/index.yaml"); self.end_headers()
        elif self.path == "/new/index.yaml":
            body = open(sys.argv[1], "rb").read()
            self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
        else:
            self.send_response(404); self.end_headers()
    def log_message(self, *a): pass
srv = http.server.HTTPServer(("127.0.0.1", 0), H)
print(srv.server_address[1], flush=True)
srv.serve_forever()
PY
python3 "$RD/server.py" "$RD/new-index.yaml" > "$RD/port" &
RD_PID=$!
trap 'kill $RD_PID 2>/dev/null || true; rm -rf "$T"' EXIT
for _ in $(seq 50); do [ -s "$RD/port" ] && break; sleep 0.1; done
RD_URL="http://127.0.0.1:$(cat "$RD/port")/old/index.yaml"
assert_eq "returns 0 when the live index sits behind a 301 redirect" "0" "$(wait_for_live_index "$RD_URL" 1.32.7 1 0 >/dev/null 2>&1; echo $?)"
assert_fails "still fails for a missing version through the redirect" wait_for_live_index "$RD_URL" 1.32.8 2 0
kill $RD_PID 2>/dev/null || true

echo "=== compact_gh_pages_history (guarded) ==="
CB="$T/cbare.git"; git init -q --bare "$CB"
CW="$T/cwork"; git clone -q "$CB" "$CW" 2>/dev/null
git -C "$CW" checkout -q -b gh-pages
echo 1 > "$CW/a.tgz"; git -C "$CW" add -A; git -C "$CW" -c user.name=t -c user.email=t@t commit -q -m "chart: publish shipwright 1.32.1"
echo 2 > "$CW/b.tgz"; git -C "$CW" add -A; git -C "$CW" -c user.name=t -c user.email=t@t commit -q -m "chart: publish shipwright 1.32.2"
git -C "$CW" push -q origin gh-pages
git -C "$CW" -c user.name=t -c user.email=t@t config user.name t; git -C "$CW" config user.email t@t
compact_gh_pages_history "$CW" 1000 origin >/dev/null
assert_eq "history is left alone under the size threshold" "2" "$(git -C "$CW" rev-list --count HEAD)"
compact_gh_pages_history "$CW" 0 origin >/dev/null
assert_eq "history is squashed to one commit above the threshold" "1" "$(git -C "$CB" rev-list --count gh-pages)"
assert_eq "squash keeps the tree" "a.tgz b.tgz" "$(git -C "$CB" ls-tree --name-only gh-pages | paste -sd' ' -)"
git -C "$CW" fetch -q origin; git -C "$CW" reset -q --hard origin/gh-pages
echo 3 > "$CW/c.tgz"; git -C "$CW" add -A; git -C "$CW" commit -q -m "chart: publish shipwright 1.32.3"
CW2="$T/cwork2"; git clone -q -b gh-pages "$CB" "$CW2" 2>/dev/null; git -C "$CW2" config user.name t; git -C "$CW2" config user.email t@t
echo 4 > "$CW2/d.tgz"; git -C "$CW2" add -A; git -C "$CW2" commit -q -m "chart: publish shipwright 1.32.4"; git -C "$CW2" push -q origin gh-pages
git -C "$CW" fetch -q origin   # lease expectation: local tip, but remote moved
assert_fails "a concurrent push makes the force-push fail (lease)" compact_gh_pages_history "$CW" 0 origin
assert_eq "the concurrent commit survives" "d.tgz" "$(git -C "$CB" ls-tree --name-only gh-pages | grep d.tgz)"

# Only objects reachable from gh-pages are measured: large objects on another
# branch or a tag in the same checkout must not trigger a squash.
CB2="$T/cbare2.git"; git init -q --bare "$CB2"
CW3="$T/cwork3"; git clone -q "$CB2" "$CW3" 2>/dev/null
git -C "$CW3" config user.name t; git -C "$CW3" config user.email t@t
git -C "$CW3" checkout -q -b gh-pages
echo 1 > "$CW3/a.tgz"; git -C "$CW3" add -A; git -C "$CW3" commit -q -m "chart: publish shipwright 1.32.1"
echo 2 > "$CW3/b.tgz"; git -C "$CW3" add -A; git -C "$CW3" commit -q -m "chart: publish shipwright 1.32.2"
git -C "$CW3" push -q origin gh-pages
git -C "$CW3" checkout -q -b big-other
head -c 2097152 /dev/urandom > "$CW3/other.bin"; git -C "$CW3" add -A; git -C "$CW3" commit -q -m "other: large"
git -C "$CW3" checkout -q --detach gh-pages
head -c 2097152 /dev/urandom > "$CW3/tagged.bin"; git -C "$CW3" add -A; git -C "$CW3" commit -q -m "tagged: large"
git -C "$CW3" tag big-tag
git -C "$CW3" checkout -q gh-pages
compact_gh_pages_history "$CW3" 1 origin >/dev/null
assert_eq "a large other branch and tag do not trigger a squash" "2" "$(git -C "$CB2" rev-list --count gh-pages)"

# The limit is in MB: about 100 KB is far under 1 MB (but over 1 KB).
CW4="$T/cwork4"; git init -q "$CW4"
head -c 102400 /dev/urandom > "$CW4/page.bin"; git -C "$CW4" add -A; git -C "$CW4" -c user.name=t -c user.email=t@t commit -q -m "chart: publish shipwright 1.32.1"
assert_fails "about 100 KB is under a 1 MB limit" gh_pages_needs_compaction "$CW4" 1

# Now put gh-pages itself over the limit.
head -c 2097152 /dev/urandom > "$CW3/page.bin"; git -C "$CW3" add -A; git -C "$CW3" commit -q -m "chart: publish shipwright 1.32.3"
git -C "$CW3" push -q origin gh-pages
assert_eq "gh-pages over the limit is pushed before the squash" "3" "$(git -C "$CB2" rev-list --count gh-pages)"

# A failed, empty or non-numeric measurement must never rewrite the history.
for mode in fail empty junk; do
  (
    git() {
      if [ "${1:-}" = -C ] && [ "${3:-}" = rev-list ]; then
        case "$mode" in
          fail) return 128 ;;
          empty) return 0 ;;
          junk) echo "n/a"; return 0 ;;
        esac
      fi
      command git "$@"
    }
    compact_gh_pages_history "$CW3" 1 origin
  ) >/dev/null 2>&1 || true
  assert_eq "a $mode measurement never rewrites gh-pages" "3" "$(git -C "$CB2" rev-list --count gh-pages)"
done
assert_fails "a directory that is not a checkout is never compacted" gh_pages_needs_compaction "$T/missing-checkout" 1

compact_gh_pages_history "$CW3" 1 origin >/dev/null
assert_eq "gh-pages over the limit is squashed to one commit" "1" "$(git -C "$CB2" rev-list --count gh-pages)"
assert_eq "the squash keeps the gh-pages tree" "a.tgz b.tgz page.bin" "$(git -C "$CB2" ls-tree --name-only gh-pages | paste -sd' ' -)"

# --- every lib function a chart-release.yml step calls is defined by the libs
# that step sources (RCN-9.18: publish called latest_chart_version without
# sourcing chart-drift-check.sh -> exit 127 in CI). Each step is checked in a
# fresh shell that sources ONLY what the step sources.
echo "=== chart-release.yml tag triggers ==="
for pat in 'admin-v*' 'metrics-v*' 'agent-v*' 'task-store-v*' 'mcp-server-v*'; do
  assert_eq "workflow triggers on $pat tags" "1" "$(grep -cF "      - \"$pat\"" "$SCRIPT_DIR/chart-release.yml")"
done

echo ""
echo "chart-release.yml steps source every lib they call into"
WF="$SCRIPT_DIR/chart-release.yml"
LIBDIR="$SCRIPT_DIR/lib"
ALL_FUNCS=$(grep -hoE '^[a-z_][a-z0-9_]*\(\)' "$LIBDIR"/*.sh | tr -d '()' | sort -u)
STEPDIR="$T/steps"; mkdir -p "$STEPDIR"
awk -v d="$STEPDIR" '/^      - name:/ { n++ } n { print > (d "/step" n ".txt") }' "$WF"
for step in "$STEPDIR"/step*.txt; do
  libs=$(grep -oE 'source \.github/workflows/lib/[a-z-]+\.sh' "$step" | awk '{print $2}' || true)
  [ -z "$libs" ] && continue
  label=$(sed -n '1s/.*name: //p' "$step")
  missing=""
  for fn in $ALL_FUNCS; do
    grep -vE '^\s*#' "$step" | grep -qE "(^|[^a-z_])${fn}([^a-z_]|$)" || continue
    # shellcheck disable=SC2086
    # Fresh bash: a subshell would inherit the libs this script already sourced.
    # shellcheck disable=SC2016
    if ! bash -c 'fn=$1; shift; for l in "$@"; do source "$l"; done; declare -F "$fn" >/dev/null' _ "$fn" $(for l in $libs; do echo "$SCRIPT_DIR/../../$l"; done) 2>/dev/null; then
      missing="$missing $fn"
    fi
  done
  assert_eq "step '$label' defines every lib function it calls" "" "${missing# }"
done

echo ""
echo "================================"
echo "Results: ${PASS} passed, ${FAIL} failed"
echo "================================"
[[ $FAIL -gt 0 ]] && exit 1
exit 0
