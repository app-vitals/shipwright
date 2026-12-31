#!/usr/bin/env bash
#
# .github/workflows/lib/chart-release.sh
#
# Publish-time logic for chart-release.yml (ADR 0001): derive the chart
# version, stamp the per-service image pins into a scratch copy of the chart,
# skip no-op publishes, build the release record and create the idempotent
# annotated chart-<version> tag. Sourced only; function definitions, no side
# effects. Needs lib/chart-tag-utils.sh sourced first (latest_tag_for_service,
# values_paths_for_service, pin_value_for_tag, update_values_tag,
# service_for_tag) and lib/library-pin.sh (library_pin_from_chart) for the
# release record.
#
# Pure awk/sed/sort/tar/git: runs the same in the workflow and the tests.
#
set -uo pipefail

# max_patch_from_index <index.yaml> <MAJOR.MINOR>
# Prints the highest patch published for MAJOR.MINOR under entries.shipwright
# (nothing when none). Returns 1 when the index is missing or has no
# `entries:` key: an unreadable index must never fall back to the floor.
max_patch_from_index() {
  local index="$1" mm="$2"
  if [ ! -f "$index" ] || ! grep -q '^entries:' "$index"; then
    echo "::error::chart index ${index} is missing or unreadable; refusing to derive a version." >&2
    return 1
  fi
  awk '
    /^  [^ -]/ { in_chart = ($0 == "  shipwright:"); next }
    in_chart && /^    version:/ {
      v = $0; sub(/^    version:[ ]*/, "", v); gsub(/"/, "", v); print v
    }
  ' "$index" | awk -F. -v mm="$mm" '$1 "." $2 == mm { print $3 }' | sort -n | tail -n1
}

# max_patch_from_tags <MAJOR.MINOR>: highest patch among local chart-* tags.
max_patch_from_tags() {
  local mm="$1"
  git tag -l "chart-${mm}.*" | sed 's/^chart-//' | awk -F. 'NF == 3 { print $3 }' | sort -n | tail -n1
}

# derive_chart_version <Chart.yaml> <index.yaml>
# MAJOR.MINOR comes from the Chart.yaml floor; the result is
# MAJOR.MINOR.(P+1), P = highest patch of that line in the index or in the
# chart-* tags, or MAJOR.MINOR.0 when the line is unpublished. Run from the
# repo checkout (reads git tags).
derive_chart_version() {
  local chart_yaml="$1" index="$2"
  local floor mm from_index from_tags max
  floor=$(sed -n 's/^version:[ ]*//p' "$chart_yaml" | head -n1 | tr -d '"')
  if ! [[ "$floor" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "::error::cannot parse a strict X.Y.Z version from ${chart_yaml} ('${floor}')" >&2
    return 1
  fi
  mm="${floor%.*}"
  from_index=$(max_patch_from_index "$index" "$mm") || return 1
  from_tags=$(max_patch_from_tags "$mm")
  max=$(printf '%s\n%s\n' "$from_index" "$from_tags" | sed '/^$/d' | sort -n | tail -n1)
  if [ -z "$max" ]; then
    echo "${mm}.0"
  else
    echo "${mm}.$(( max + 1 ))"
  fi
}

# stamp_pins <values.yaml>
# Writes the latest release tag of every service into its values.yaml image
# path(s) and prints one "service=tag" line per stamped service (sorted by
# service). A service without a release tag is skipped with a warning on
# stderr. Run from the repo root (latest_tag_for_service reads git tags and
# agent/Dockerfile).
stamp_pins() {
  local values="$1" service tag path
  for service in admin metrics agent task-store chat mcp-server; do
    tag=$(latest_tag_for_service "$service")
    if [ -z "$tag" ]; then
      echo "::warning::no release tag for ${service}; leaving its default pin unchanged" >&2
      continue
    fi
    while IFS= read -r path; do
      update_values_tag "$values" "$path" "$(pin_value_for_tag "$tag")" || return 1
    done < <(values_paths_for_service "$service")
    printf '%s=%s\n' "$service" "$tag"
  done | sort
}

# stamp_chart_yaml <Chart.yaml> <version> <pins_csv>
# Sets `version:` and replaces the artifacthub.io/changes annotation with one
# entry describing the stamped pins. Only ever applied to the scratch copy.
stamp_chart_yaml() {
  local chart_yaml="$1" version="$2" pins="$3" tmp
  tmp=$(mktemp)
  awk -v ver="$version" -v pins="$pins" '
    /^version:/ { print "version: " ver; next }
    /^  artifacthub\.io\/changes:/ {
      print
      print "    - kind: changed"
      print "      description: \"chart " ver " pins: " pins "\""
      skip = 1
      next
    }
    skip && /^    / { next }
    { skip = 0 }
    { print }
  ' "$chart_yaml" > "$tmp" && mv "$tmp" "$chart_yaml"
}

# _normalized_extract <tgz> <dir>: unpack and drop the per-publish fields
# (Chart.yaml version and the artifacthub changes annotation).
_normalized_extract() {
  mkdir -p "$2" && tar -xzf "$1" -C "$2" || return 1
  local f="$2/shipwright/Chart.yaml"
  [ -f "$f" ] && awk '
    /^version:/ { next }
    /^  artifacthub\.io\/changes:/ { skip = 1; next }
    skip && /^    / { next }
    { skip = 0; print }
  ' "$f" > "$f.n" && mv "$f.n" "$f"
  return 0
}

# chart_packages_equivalent <a.tgz> <b.tgz>
# True (0) when two packages differ only in the Chart.yaml version and
# artifacthub changes annotation: the no-empty-versions guard.
chart_packages_equivalent() {
  local d
  d=$(mktemp -d)
  _normalized_extract "$1" "$d/a" && _normalized_extract "$2" "$d/b" \
    && diff -r "$d/a" "$d/b" >/dev/null
  local rc=$?
  rm -rf "$d"
  return $rc
}

# release_record <version> <source_sha> <pins_csv> <library_version> <run_url>
# The annotated tag message.
release_record() {
  local version="$1" sha="$2" pins="$3" library="$4" run="$5" pin
  printf 'Release shipwright chart %s\n\n' "$version"
  printf 'Chart: %s\n' "$version"
  printf 'Source-Commit: %s\n' "$sha"
  # nosemgrep: bash.lang.security.ifs-tampering.ifs-tampering -- IFS is local to release_record and only splits the comma-separated pins
  local IFS=','
  for pin in $pins; do
    printf 'Pin: %s\n' "$pin"
  done
  printf 'Library: agent-platform %s\n' "$library"
  printf 'Run: %s\n' "$run"
}

# publish_chart_tag <version> <sha> <message_file> [remote=origin]
# Creates and pushes the annotated tag chart-<version> at <sha>. Idempotent:
# an existing tag (local or remote) at the same commit exits 0 untouched; at a
# different commit it fails (a tag is never moved). Call it last, after the
# gh-pages push succeeded.
publish_chart_tag() {
  local version="$1" sha="$2" msg="$3" remote="${4:-origin}"
  local tag="chart-${version}" remote_sha local_sha full
  full=$(git rev-parse "${sha}^{commit}") || return 1

  remote_sha=$(git ls-remote --tags "$remote" "refs/tags/${tag}^{}" | awk '{print $1}' | head -n1)
  [ -z "$remote_sha" ] && remote_sha=$(git ls-remote --tags "$remote" "refs/tags/${tag}" | awk '{print $1}' | head -n1)
  if [ -n "$remote_sha" ]; then
    if [ "$remote_sha" = "$full" ]; then
      echo "Tag ${tag} already exists at ${full}; nothing to do."
      return 0
    fi
    echo "::error::tag ${tag} already exists at ${remote_sha}, not ${full}; refusing to move it." >&2
    return 1
  fi

  local_sha=$(git rev-parse -q --verify "refs/tags/${tag}^{commit}" 2>/dev/null || true)
  if [ -n "$local_sha" ] && [ "$local_sha" != "$full" ]; then
    echo "::error::local tag ${tag} points at ${local_sha}, not ${full}; refusing to reuse it." >&2
    return 1
  fi
  if [ -z "$local_sha" ]; then
    git tag -a "$tag" "$full" -F "$msg" || return 1
  fi
  git push "$remote" "refs/tags/${tag}"
}

# recorded_release <gh-pages-dir> <version>
# Prints the release record stored in the body of the gh-pages commit that
# published <version> (nothing for versions published before records existed).
# Lets a re-run create a tag a failed run never got to.
recorded_release() {
  local dir="$1" version="$2" sha
  sha=$(git -C "$dir" log -n1 --format=%H \
    --grep="^chart: publish shipwright ${version//./\\.}\$" 2>/dev/null) || return 0
  [ -n "$sha" ] || return 0
  git -C "$dir" log -n1 --format=%b "$sha" | sed '/^$/d'
}

# record_field <record> <Key>: prints the value of a "Key: value" line.
record_field() {
  printf '%s\n' "$1" | sed -n "s/^$2: //p" | head -n1
}

# tag_missing_chart_versions <gh-pages-dir> <floor> [remote=origin]
# Creates chart-<version> for EVERY published version above <floor> that has
# no tag yet and has a release record, not only the current run's version: a
# run that published N but failed before tagging is recovered by any later run,
# even one that publishes N+1. Versions without a record are skipped. Tries
# every version, then returns 1 if any tag failed (e.g. would move a tag).
# Needs lib/chart-drift-check.sh sourced (versions_missing_chart_tag).
tag_missing_chart_versions() {
  local dir="$1" floor="$2" remote="${3:-origin}" missing v record msg rc=0
  missing=$(versions_missing_chart_tag "$dir/index.yaml" "$floor") || return 1
  if [ -z "$missing" ]; then
    echo "Every published chart version above ${floor} has a chart-<version> tag."
    return 0
  fi
  msg=$(mktemp)
  while IFS= read -r v; do
    [ -z "$v" ] && continue
    record=$(recorded_release "$dir" "$v")
    if [ -z "$record" ]; then
      echo "No release record for ${v}; nothing to tag."
      continue
    fi
    printf '%s\n' "$record" > "$msg"
    publish_chart_tag "$v" "$(record_field "$record" Source-Commit)" "$msg" "$remote" || rc=1
  done <<< "$missing"
  rm -f "$msg"
  return $rc
}

# ---------------------------------------------------------------------------
# gh-pages retention. The Pages site (the .tgz packages + index.yaml) must stay
# under GitHub's 1 GB published-site limit, so a publish keeps only the newest
# CHART_RETENTION_KEEP versions of the chart plus every PINNED version.
#
# "Pinned" = (a) the version being published and (b) every version listed in
# .github/workflows/chart-retention-pins.txt (one X.Y.Z per line, '#' comments
# and blank lines ignored). Pin a version there when something outside this
# repo still installs it by number. A pin that is not published is ignored.
#
# Legacy entries (urls pointing at old GitHub Release assets, no .tgz on
# gh-pages) are treated like any other version: kept while inside the
# retention window or pinned, dropped from index.yaml once older. They have no
# local file to delete, and are never dropped for lacking one.
# ---------------------------------------------------------------------------

# _index_versions <index.yaml>: every `    version:` under entries.shipwright.
_index_versions() {
  awk '
    /^  [^ -]/ { in_chart = ($0 == "  shipwright:"); next }
    in_chart && /^    version:/ {
      v = $0; sub(/^    version:[ ]*/, "", v); gsub(/"/, "", v); print v
    }
  ' "$1"
}

# _select_from_stdin <keep> [pins...]
# Reads versions (any order, duplicates ok) on stdin; prints the newest <keep>
# plus any pinned one that is present, newest first, de-duplicated.
_select_from_stdin() {
  local keep="$1"; shift
  if ! [[ "$keep" =~ ^[1-9][0-9]*$ ]]; then
    echo "::error::retention keep-count must be a positive integer (got '${keep}')" >&2
    return 1
  fi
  local all pinfile
  all=$(sed '/^$/d' | sort -V -r -u)
  pinfile=$(mktemp)
  printf '%s\n' "$@" > "$pinfile"
  printf '%s\n' "$all" | awk -v keep="$keep" -v pf="$pinfile" '
    BEGIN { while ((getline p < pf) > 0) if (p != "") pin[p] = 1 }
    NF { n++; if (n <= keep || ($0 in pin)) print }
  '
  rm -f "$pinfile"
}

# select_versions_to_keep <index.yaml> <keep-count> [pins...]
# Prints the versions to keep, newest first (sort -V). Returns 1 on an
# unreadable index or a bad keep-count.
select_versions_to_keep() {
  local index="$1" keep="$2"; shift 2
  if [ ! -f "$index" ] || ! grep -q '^entries:' "$index"; then
    echo "::error::chart index ${index} is missing or unreadable; refusing to prune." >&2
    return 1
  fi
  _index_versions "$index" | _select_from_stdin "$keep" "$@"
}

# read_retention_pins <pins-file>: prints the pinned versions (nothing when the
# file is missing).
read_retention_pins() {
  [ -f "$1" ] || return 0
  sed -e 's/#.*//' -e 's/[[:space:]]//g' -e '/^$/d' "$1"
}

# filter_index_versions <index.yaml> <keep-file>
# Rewrites <index.yaml> in place, dropping every entries.shipwright item whose
# version is not listed in <keep-file>. Order of the remaining entries is kept.
filter_index_versions() {
  local index="$1" keepfile="$2" tmp
  tmp=$(mktemp)
  awk -v kf="$keepfile" '
    BEGIN { while ((getline k < kf) > 0) if (k != "") keep[k] = 1 }
    function flush() {
      if (nbuf && (ver in keep)) printf "%s", buf
      buf = ""; nbuf = 0; ver = ""
    }
    /^[^ ]/ || /^  [^ -]/ { flush(); in_chart = ($0 == "  shipwright:"); print; next }
    in_chart && /^  - / { flush(); buf = $0 "\n"; nbuf = 1; next }
    in_chart && nbuf {
      buf = buf $0 "\n"
      if ($0 ~ /^    version:/) { ver = $0; sub(/^    version:[ ]*/, "", ver); gsub(/"/, "", ver) }
      next
    }
    { print }
    END { flush() }
  ' "$index" > "$tmp" && mv "$tmp" "$index"
}

# prune_chart_site <site-dir> <keep-count> [pins...]
# Run after the new package is copied into <site-dir> and BEFORE
# `helm repo index --merge`. Candidates are the union of the index entries and
# the shipwright-*.tgz files on disk (the new package is not in the index yet,
# and an orphan .tgz would otherwise be re-added by the merge). Deletes every
# non-kept package and filters index.yaml to the kept versions. Prints the
# kept versions' count and the number of packages removed.
prune_chart_site() {
  local dir="$1" keep="$2"; shift 2
  local index="$dir/index.yaml" kept keepfile f v removed=0
  if [ ! -f "$index" ] || ! grep -q '^entries:' "$index"; then
    echo "::error::chart index ${index} is missing or unreadable; refusing to prune." >&2
    return 1
  fi
  kept=$({
    _index_versions "$index"
    for f in "$dir"/shipwright-*.tgz; do
      [ -e "$f" ] || continue
      v=${f##*/shipwright-}; echo "${v%.tgz}"
    done
  } | _select_from_stdin "$keep" "$@") || return 1
  keepfile=$(mktemp)
  printf '%s\n' "$kept" > "$keepfile"
  for f in "$dir"/shipwright-*.tgz; do
    [ -e "$f" ] || continue
    v=${f##*/shipwright-}; v=${v%.tgz}
    if ! grep -qxF "$v" "$keepfile"; then rm -f "$f"; removed=$(( removed + 1 )); fi
  done
  filter_index_versions "$index" "$keepfile" || { rm -f "$keepfile"; return 1; }
  echo "Retention: kept $(sed '/^$/d' "$keepfile" | wc -l | tr -d ' ') version(s), removed ${removed} package(s)."
  rm -f "$keepfile"
}

# gh_pages_needs_compaction <gh-pages-dir> <max-mb>
# True (0) when the objects HEAD (gh-pages) reaches weigh more than <max-mb> MB.
# Only reachable objects count: the checkout's .git also holds every other
# branch and tag (fetch-depth 0), which must not force a rewrite. Only then is
# history rewritten (retention alone shrinks the site, not the pack of old
# packages). A failed, empty or non-numeric measurement is false: never rewrite.
gh_pages_needs_compaction() {
  local dir="$1" max_mb="$2" bytes
  bytes=$(git -C "$dir" rev-list --disk-usage --objects HEAD 2>/dev/null) || return 1
  [[ "$bytes" =~ ^[0-9]+$ ]] || return 1
  [ "$bytes" -gt $(( max_mb * 1024 * 1024 )) ]
}

# compact_gh_pages_history <gh-pages-dir> <max-mb> [remote=origin] [tag-floor]
# Replaces the gh-pages history with one commit of the current tree, pushed
# with --force-with-lease pinned to the tip we started from (a concurrent push
# makes it fail rather than clobber). TRADE-OFF: the release records that
# tag recovery (recorded_release) reads live in the commit bodies being
# discarded, so every published version above <tag-floor> is tagged FIRST
# (tag_missing_chart_versions); any failure aborts with the history intact.
# Versions with no record and no tag stay unrecoverable, as before. Needs
# lib/chart-drift-check.sh and chart-tag-utils.sh sourced.
compact_gh_pages_history() {
  local dir="$1" max_mb="$2" remote="${3:-origin}" floor="${4:-}" tip tree new
  if ! gh_pages_needs_compaction "$dir" "$max_mb"; then
    echo "gh-pages history is under ${max_mb} MB; not rewriting."
    return 0
  fi
  if [ -n "$floor" ]; then
    tag_missing_chart_versions "$dir" "$floor" "$remote" || {
      echo "::error::cannot tag every recorded version; refusing to rewrite gh-pages history." >&2
      return 1
    }
  fi
  tip=$(git -C "$dir" rev-parse HEAD) || return 1
  tree=$(git -C "$dir" rev-parse 'HEAD^{tree}') || return 1
  new=$(git -C "$dir" commit-tree "$tree" -m "chart: compact gh-pages history" \
    -m "History before ${tip} was squashed to keep the branch small.") || return 1
  git -C "$dir" push "$remote" "${new}:refs/heads/gh-pages" \
    "--force-with-lease=refs/heads/gh-pages:${tip}" || return 1
  git -C "$dir" reset --hard "$new" >/dev/null
  git -C "$dir" reflog expire --expire=now --all
  git -C "$dir" gc --prune=now --quiet
  echo "gh-pages history compacted to ${new}."
}

# wait_for_live_index <index-url> <version> [attempts=20] [interval=30]
# Polls the published index until `    version: <version>` is listed. A
# successful push is not a successful Pages deploy (the 1.32.921 deploy timed
# out while the workflow stayed green), so fail loudly when it never appears.
wait_for_live_index() {
  local url="$1" version="$2" attempts="${3:-20}" interval="${4:-30}" i body
  for ((i = 1; i <= attempts; i++)); do
    # Capture before grepping: piping curl into `grep -q` under pipefail fails
    # when grep exits on the first match and curl gets SIGPIPE (exit 23).
    if body=$(curl -fsSL "$url" 2>/dev/null) && grep -qx "    version: ${version}" <<<"$body"; then
      echo "Chart ${version} is listed in ${url}."
      return 0
    fi
    echo "Waiting for chart ${version} in ${url} (${i}/${attempts})..."
    [ "$i" -lt "$attempts" ] && sleep "$interval"
  done
  echo "::error::chart ${version} not listed in ${url} after $(( attempts * interval ))s; the Pages deploy did not publish it." >&2
  return 1
}
