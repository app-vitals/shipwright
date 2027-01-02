---
name: security-scan
description: Scan a repo (required --repo) for secrets, dependency CVEs, SBOM, published-image CVEs (from the image-scan artifact), GitHub Actions issues, authn/authz anti-patterns, and posture gaps across three tiers. Records PatrolFindings in the task store; no repo files, no code changes.
---

# Security Scan

Run a report-only, three-tier security scan against a single repo (named by the required
`--repo`) and record the findings as `PatrolFinding`s in the task store, with one run and its
metrics. All finding detail lives in the store; nothing is written to any repo path. This skill
makes **no code changes** — it reads, runs read-only tools, and records only. A companion `/security-fix` skill (not this one) acts
on the findings.

The three tiers are:

- **Tier 1 — real binaries.** Pinned-version, sha256-verified downloads of `betterleaks` (secret
  scan, full history), `syft` (SBOM generation), and `zizmor` (GitHub Actions workflow lint). Two further Tier 1 inputs are
  not binaries: Step 3.6 reads the Grype reports the repo's own `image-scan.yml` workflow
  publishes as the `image-scan-report` artifact (published-image CVEs), and Step 3.7 reads the
  osv-scanner report its `dependency-scan.yml` workflow publishes as the `dependency-scan-report`
  artifact (lockfile CVEs). This skill runs no dependency scanner itself: it never runs
  osv-scanner or Grype and downloads no vulnerability database. Each tool has an explicit
  per-tool fallback — if its download or checksum step fails, that one tool's findings are
  skipped, the gap is noted in the summary, and the scan continues. **A single tool's download
  failure must never fail or abort the whole scan.**
- **Tier 2 — LLM-driven checks.** The security questions in `references/principles.yml`, the same
  list `review` asks of a PR, answered by reading the code. No binaries.
- **Tier 3 — posture checks.** Presence checks for `SECURITY.md`, an SBOM artifact (from
  Tier 1's syft output), branch-protection status, CODEOWNERS, and image-scan posture (workflow present,
  fresh, and on the current Grype pin — only for repos that publish images).

> **Trivy is deliberately excluded.** Trivy is a very common container/SBOM scanner, so its
> absence here is intentional and worth documenting: Trivy suffered a supply-chain compromise
> in March 2026 (advisory **GHSA-69fq-xp46-6x23**). Until that is fully resolved and
> re-audited, this skill uses **Syft** (an Anchore project) instead for SBOM generation and
> leaves container CVE scanning to Grype in the repo's own CI. Published-image CVE scanning is
> the Grype-based **image-scan flow** (the repo's `image-scan.yml` workflow, read in Step 3.6),
> never Trivy. Do not reintroduce Trivy here without an explicit
> security review.

## Patrol contract

- **Goal:** `security-patrol`: no open secrets, vulnerabilities or posture gaps.
- **Scan:** `security-scan`. Changes no code.
- **Fix:** `security-fix` queues routed tasks.
- **Ratchet metric:** None.
- **Readiness check:** e.g. `no-critical-security-findings`, `no-high-security-finding-stale`.
- **Suppressions:** Step 5.5 drops findings matched in `.shipwright/suppressions.yml`.

---

## Setup: Parse Arguments

- `--repo org/repo` — **required** (see Step 2; a usage error is printed without it)
- `--cron ID` — the system-cron id for the recorded run (default `security-patrol`)
- `--init` — write a starter `.shipwright/security-principles.yml` to the project and exit (no scan)
- `--summary` — print counts only
- `--dry-run` — run the full scan and diff but record nothing; print what would be recorded

---

## Step 1: Handle `--init` Flag

If the `--init` flag was passed:

1. Check whether `.shipwright/security-principles.yml` or the deprecated `.claude/shipwright/security-principles.md` already exists in the project root.
   - If either exists, print: "Config already exists at `<that path>`. Edit it to customize security checks for this project." and stop. If only the legacy file exists, also print: "Deprecated: `.claude/shipwright/security-principles.md` is read as a fallback. Move it to `.shipwright/security-principles.yml`."
2. If neither exists, create `.shipwright/` and write `.shipwright/security-principles.yml` in the project root: an empty `principles:` list plus a comment showing how to override a principle by id, disable one with a reason, or add one (shape: `references/principles-pattern.md`, "Resolution"). Never write under `.claude/shipwright` — agents cannot write there.
3. Print: "Created `.shipwright/security-principles.yml`. Edit it to customize security checks for this project. Re-run `/security-scan` to start scanning."
4. Stop — do not run the scan.

See `references/principles-pattern.md` (relative to the plugin root) for the canonical
description of this override pattern — schema, override semantics, and init flow —
shared with `entropy-scan`.

---

## Step 2: Resolve the Repo, Derive `repo-slug`

This skill scans exactly one repo per invocation, named by the required `--repo org/repo`
argument (e.g. `app-vitals/shipwright`). If `--repo` is missing or not `org/repo`, print and stop:

```
Usage: /security-scan --repo org/repo [--cron ID] [--summary] [--dry-run] [--init]
Error: --repo is required.
```

Set `REPO` to the `--repo` value and `CRON_ID` to the `--cron` value (the system-cron id the
scheduler passes; default `security-patrol`). `cd` into the repo's local clone
before Step 3.

Derive `repo-slug`: **the last path segment, lowercased** — e.g. `app-vitals/shipwright` →
`shipwright`. Compute the ISO week as `YYYY-Www` (e.g. `2026-W29`) from the current UTC date.

**Why this matters (critical):** finding fingerprints are namespaced as
`security-{rule}-{repo-slug}-{YYYY-Www}` — rule + **repo-slug** + ISO week — **not** just
`{rule}-{YYYY-Www}`. This avoids the known `entropy-fix` task-ID **collision** bug: when an
ID is built from rule + week only, the same rule firing in two repos in the same ISO week
produces an identical ID, and the second repo's run silently no-ops.

---

## Step 2.5: Load Security Principles

Resolve the project's security principles per `references/principles-pattern.md` ("Resolution"),
from the repo root (read-only):

```bash
bun "${CLAUDE_PLUGIN_ROOT}/scripts/principles.ts" --name security-principles --default "${CLAUDE_PLUGIN_ROOT}/references/principles.yml" --legacy-dir ".claude/shipwright" "$PWD"
```

It prints JSON (`source`, `path`, `notices`, `principles`, `disabled`): `.shipwright/security-principles.yml`
merged by id over the plugin default, else the deprecated `.claude/shipwright/security-principles.md` in
full, else the plugin default `references/principles.yml`.

1. Print every `notices` entry (the `Deprecated:` line when the legacy file is read or ignored) and the
   source used.
2. If it exits non-zero, print its stderr (each error names the file and field) and stop: do not scan
   with a half-applied config. Record nothing.
3. Keep the `security`-domain entries of `principles`. They are the questions Step 4 asks, the same
   list `review` asks of a PR: `statement` says what is and is not a problem, `detection` (when
   present) says where to look, and an overridden `severity` replaces the default severity of the
   findings that question records.
4. A disabled principle switches off the check it drives: `hardcoded_secrets` skips Step 4 item 2
   (`hardcoded-credential`), and `authn_authz_boundary` skips Step 4 item 1 (the access-control
   review). Any other disabled entry is not asked in Step 4 item 3. List each disabled id with its reason in the Step 9 summary. Tier 1 tools and Tier 3
   posture checks are not principle-driven and always run.

---


## Step 3: Tier 1 — Real Binary Tools (pinned + sha256-verified)

Each tool below follows the **exact same pinned-version + sha256sum-verify + extract pattern**
as `.github/workflows/ci.yml`'s existing secret-scan step:

```
curl -sSfL "<pinned release asset URL>" -o <archive>
echo "<sha256>  <archive>" | sha256sum -c
tar -xz -f <archive> <binary>   # (or chmod +x for a bare binary)
./<binary> <read-only scan command>
```

**Per-tool fallback (applies to every tool in this step):** wrap each tool's
download+checksum in its own guarded block. If the `curl` download **or** the `sha256sum -c`
verification fails for a specific tool, do **not** abort the scan. Instead:

1. Skip only that tool's findings.
2. Count it in `tools_skipped` and note it in the summary, e.g.
   `betterleaks: download failed, skipped — see error above`.
3. Continue with the remaining tools.

The overall scan must **never fail** just because one tool's binary couldn't be fetched or
verified.

**Stage tool binaries outside the scan target.** Before Step 3.1's betterleaks download, create
one staging directory for all three tools' downloads and reuse it for the rest of Step 3:

```bash
TOOLS_DIR="$(mktemp -d)"
```

Every tool's `curl -o`, `tar -xz -f ... -C`, `chmod +x`, and binary-invocation path below uses
`$TOOLS_DIR` — never a bare filename in the repo root. This matters because syft's `dir:.`
scan (Step 3.4) walks the **entire** repo-root filesystem tree. If a tool's own downloaded
archive/binary is sitting in the repo root when `dir:.` runs, syft's binary classifier reads
that binary's own embedded Go module info and lists those modules in the SBOM as if they were
repo code (self-pollution). Staging every tool's download in `$TOOLS_DIR` (outside the repo
root, and never itself a scan target) fixes this for all three tools at once, including
betterleaks' and zizmor's binaries. The `--exclude './node_modules/**' --exclude './worktrees/**'`
flags on syft (Step 3.0) are an unrelated environment-noise fix — syft still scans `.` (the
real repo root); only the tool binaries' own location moves.

> **Checksum provenance.** All three checksums below were independently verified — downloaded
> and hashed locally, then cross-checked against each vendor's published manifest
> (`betterleaks`: the release's `checksums.txt`;
> `syft`: `syft_{version}_checksums.txt`; `zizmor`: no vendor checksums.txt is published for
> this release, so its digest is GitHub's own release-asset SHA256, confirmed by an
> independent local download+hash). Whenever a pinned version is bumped, the new checksum
> **must** be re-verified the same way — download the asset, `sha256sum` it locally, and
> cross-check against the vendor's manifest where one exists. Never substitute a
> plausible-looking but unverified hash. If a tool's checksum cannot be verified, treat that
> tool as unavailable and use its per-tool fallback rather than shipping a fake hash.

### 3.0 Exclude Scan-Environment Noise (before running any tool below)

Two non-codebase environment artifacts have repeatedly caused **false-positive** noise from
directory scans: a stale `node_modules/` left over from a previously-fixed
dependency pin, and a leftover `worktrees/` side-checkout nested inside the repo root (e.g.
from a worktree created with a relative instead of absolute target path). Neither is
codebase content — both must be excluded from every Tier 1 scan target so environment
staleness never masquerades as a new/regressed finding:

- **syft** (`dir:` mode) does not respect `.gitignore` at all — it walks the full
  filesystem tree under the given path. It accepts repeatable `--exclude <glob>` flags
  (verified by running it against a fixture with a lockfile nested
  under `node_modules/` and `worktrees/` — the flag suppresses matches from both without
  affecting real source paths). Always pass:
  ```
  --exclude './node_modules/**' --exclude './worktrees/**'
  ```
- **betterleaks** is unaffected: its full-history scan (Step 3.1) walks committed git objects,
  not the working tree, so untracked `node_modules/`/`worktrees/` directories never appear
  in its results.

### 3.1 betterleaks — secret scan (full history)

Walks the commits of every ref, so secrets committed and later removed are still caught. Findings
are recorded under the rule `gitleaks-secret`; the name is kept so that open tasks and records
still match.

```bash
curl -sSfL "https://github.com/betterleaks/betterleaks/releases/download/v2.0.3/betterleaks_2.0.3_linux_x64.tar.gz" -o "$TOOLS_DIR/betterleaks.tar.gz"
echo "08300905d9c526a19712779ba05084a734ed9fdcc633da72a8ec4a708a6ba2ac  $TOOLS_DIR/betterleaks.tar.gz" | sha256sum -c
tar -xz -f "$TOOLS_DIR/betterleaks.tar.gz" -C "$TOOLS_DIR" betterleaks
```

```bash
set -o pipefail
set -- --validate=false --analyze=false --max-archive-depth=0
if [ -f .betterleaks.toml ]; then
  set -- "$@" --config .betterleaks.toml
elif [ -f .gitleaks.toml ]; then
  echo "NOTICE: .gitleaks.toml is not read and there is no .betterleaks.toml"
fi
if [ -f .betterleaksignore ]; then set -- "$@" --ignore-file .betterleaksignore; fi
"$TOOLS_DIR/betterleaks" git . "$@" --silent --log-level error --exit-code 0 --output - |
  jq -n --rawfile old <(cat .gitleaksignore 2>/dev/null) '
    ($old | split("\n") | map(gsub("^\\s+|\\s+$"; ""))) as $old
    | input
    | if .schema_version != "1" or .scan.state != "complete" then error("incomplete scan") else . end
    | [ .findings[]
        # Passwords need the entropy that generic-api-key asks for.
        | select((.rule_id | IN("generic-password", "generic-credential-uri") | not) or .match.entropy > 3.5)
        | { rule: .rule_id, file: .location.path, line: .location.start_line, commit: .attributes["git.sha"] }
        # gitleaks reported passwords as generic-api-key.
        | (if .rule == "generic-password" then .rule, "generic-api-key" else .rule end) as $rule
        | . + { old: "\(.file):\($rule):\(.line)" } ]
    | group_by([.commit, .file, .line, .rule])
    | map(select(any(.[]; (.old, "\(.commit):\(.old)") | IN($old[])) | not) | .[0] | del(.old))
  ' > "$TOOLS_DIR/secrets-report.json"
```

`secrets-report.json` is a list of `{rule, file, line, commit}`. Record each as a finding (Step 6)
with the description `<rule> (commit <commit>)`. A non-zero exit means the scan did not finish:
treat betterleaks as skipped (`tools_skipped`), never as a clean result.

- **Never validate.** `-v`, `--validate` and `--analyze` send the found secrets to their providers.
  Keep both `=false` flags on every call; they also override the environment.
- **The raw report holds secret values**, so it only goes through the pipe: never write, print or
  log it. Do not use `--redact` instead: it also replaces a short secret inside file paths and rule
  names.
- **Suppressions.** `.betterleaksignore` holds the SHA-256 of a confirmed false positive, one per
  line with comments on their own lines, and hides that value in every commit, file and rule.
  Nothing is loaded from the repo unless it is passed. Existing `.gitleaksignore` entries
  (`commit:file:rule:startLine`) are still honored, but new ones are not added. Entries are only
  added when a human confirms a false positive while closing a HITL task via `/shipwright:hitl`
  (see GLB-2.2), never automatically.
- **Config.** `.betterleaks.toml` is used when the repo has one. `.gitleaks.toml` is not read:
  Betterleaks v2 rejects its allowlist format, so a repo that relies on it must carry the
  allowlist over to a `.betterleaks.toml`
  ([how](https://github.com/app-vitals/shipwright/blob/main/docs/migration.md)). When the command
  prints the `NOTICE`, values that file allowed come back as findings: still record them, and add
  the notice line to the Step 9 summary.

### 3.4 syft — SBOM generation

Syft is an Anchore project and publishes `syft_{version}_linux_amd64.tar.gz` plus a
`syft_{version}_checksums.txt` manifest per release. Its SBOM output
feeds Tier 3's SBOM-presence posture check.

```bash
curl -sSfL "https://github.com/anchore/syft/releases/download/v1.27.1/syft_1.27.1_linux_amd64.tar.gz" -o "$TOOLS_DIR/syft.tar.gz"
echo "c2cb5867a238baf41adf15f7e01e28cbd886378859eed81e52c080ca0346eefe  $TOOLS_DIR/syft.tar.gz" | sha256sum -c
tar -xz -f "$TOOLS_DIR/syft.tar.gz" -C "$TOOLS_DIR" syft
"$TOOLS_DIR/syft" dir:. --exclude './node_modules/**' --exclude './worktrees/**' -o cyclonedx-json="$TOOLS_DIR/sbom.cyclonedx.json"
```

The generated `sbom.cyclonedx.json` is the SBOM artifact Tier 3 checks for. Note: this SBOM's
package cataloger currently produces **zero** `pkg:npm/` entries for Bun-lockfile repos, so it
is not a reliable source for enumerating npm/bun dependencies. Dependency CVEs come from Step 3.7.

### 3.5 zizmor — GitHub Actions workflow lint

zizmor is a Rust/cargo-dist project; it moved from `woodruffw/zizmor` to the `zizmorcore/zizmor`
org, and its linux release asset is `zizmor-x86_64-unknown-linux-gnu.tar.gz` (no version in
the filename, and the tarball contains the `zizmor` binary directly — no subdirectory to
strip). No vendor `checksums.txt` is published for this release; GitHub computes and exposes
a SHA256 digest for each release asset, which was independently confirmed by downloading the
asset and hashing it locally.

```bash
curl -sSfL "https://github.com/zizmorcore/zizmor/releases/download/v1.27.0/zizmor-x86_64-unknown-linux-gnu.tar.gz" -o "$TOOLS_DIR/zizmor.tar.gz"
echo "277f2bd8fd37cf60c42ab7afca6faa884e65440fa31e02b44bdaae60f62a358f  $TOOLS_DIR/zizmor.tar.gz" | sha256sum -c
tar -xz -f "$TOOLS_DIR/zizmor.tar.gz" -C "$TOOLS_DIR" zizmor
"$TOOLS_DIR/zizmor" --format json .github/workflows/ > "$TOOLS_DIR/zizmor-report.json"
```

If the repo has no `.github/workflows/` directory, record "no workflows to scan" — not a
failure.

### 3.5a Suppress zizmor Findings Already Covered by `.github/zizmor.yml`

zizmor supports its own `ignore` config in `.github/zizmor.yml`, keyed by exact `file:line`.
That native matching is fragile for this purpose: it pins an **exact line number**, and any
commit that shifts lines above an ignored step — even an unrelated change elsewhere in the
workflow file — moves the finding to a new line and breaks the exact match. When that
happens, a finding a human already reviewed and explicitly accepted as risk silently
resurfaces in `zizmor-report.json` as if it were new, purely from line drift, not from any
change to the risk decision itself. This step applies a drift-tolerant suppression filter on
top of zizmor's raw output before any zizmor finding reaches Step 6 — so a reader skimming
Step 6 should know zizmor findings have already been filtered by the time they get there.

1. **No `.github/zizmor.yml`.** If the file does not exist in the repo, skip this filter
   entirely — proceed with every zizmor finding unfiltered.
2. **Parse ignore entries.** If it exists, parse every rule's `ignore` list into
   `{rule, file, line, stepName}` tuples. Each entry is `{file}:{line}` followed by a
   trailing `# "Step Name" — reason` comment — the step name is the quoted text immediately
   after the `#`. For example, this repo's own `.github/zizmor.yml` has entries like:
   ```
   artipacked:
     ignore:
       - auto-bump-chart.yml:178 # "Checkout main" — pushed from by `git push -u origin "$BRANCH"`
   ```
   which parses to `{rule: "artipacked", file: "auto-bump-chart.yml", line: 178, stepName: "Checkout main"}`.
3. **Match each zizmor finding against the parsed tuples**, rule+file first:
   - No rule+file match in the ignore list → keep the finding; it is not suppressed.
   - Rule+file match found → treat it as the same accepted-risk step (and suppress it) when
     **either**:
     (a) the finding's line is within a small tolerance of the ignore entry's line (±5
     lines), **or**
     (b) re-reading the named workflow file confirms a step named `stepName` still exists
     at/near the finding's actual line (handles drift larger than the tolerance).
   - If neither holds — the named step is gone or renamed — do **not** suppress. Let the
     finding proceed normally; it may be a genuinely new or different finding at that
     location, not the same accepted-risk decision.
4. **Suppressed findings are dropped here, before Step 6.** A suppressed finding gets no
   finding record at all — it is never recorded (Step 8) or diffed against the store
   (Step 7). Step 7's "open in the store but absent from this run ⇒ resolved" logic already handles the case where a finding that used
   to be unresolved becomes suppressed on a later run — no additional store-side logic is
   needed for that transition.

### 3.6 image-scan artifact — published-image CVEs (`image-cve`)

Images a repo publishes are scanned by the repo's own `.github/workflows/image-scan.yml`
(schedule + `workflow_dispatch`; contract in `references/image-scan-workflow-template.md`),
which uploads the artifact `image-scan-report` holding one Grype JSON report per image,
`grype-<image>.json`. The workflow never fails on findings, so a green run says nothing about
CVEs — this step reads the reports. No binary is downloaded here (the reports were produced
by the workflow's pinned Grype).

1. **Find the latest successful default-branch run.** Skip this step quietly if the repo has no
   `image-scan.yml` (Step 5 handles the posture side). Only runs on the default branch are read,
   never a pull request branch's run:
   ```bash
   DEFAULT_BRANCH=$(gh repo view "$REPO" --json defaultBranchRef --jq .defaultBranchRef.name)
   gh run list --repo "$REPO" --workflow image-scan.yml --branch "$DEFAULT_BRANCH" --status success \
     --limit 1 --json databaseId,createdAt,conclusion
   ```
   If the default branch cannot be resolved (the command fails or prints nothing), treat this step as
   skipped and set the inconclusive note. `gh run list --branch ""` applies no filter, so never run unfiltered.
2. **Download the artifact into a temp dir** — never in the repo:
   ```bash
   IMG_DIR="$TOOLS_DIR/image-scan-report"
   gh run download "$RUN_ID" --repo "$REPO" --name image-scan-report --dir "$IMG_DIR"
   ```
3. **Extract matches.** For each `grype-<image>.json`, take every entry of `matches[]` where
   `vulnerability.severity` is `High` or `Critical` **and** `vulnerability.fix.state` is
   `"fixed"` (a fix exists). Unfixed/`not-fixed`/`wont-fix`/`unknown` matches and lower
   severities are not recorded — nothing actionable. Each match becomes one entry
   `{file: <image>, line: 0, severity: <critical|high>, description: "<CVE id> (<alias>, ...) <package>@<version> (fixed in <fix.versions>)"}`
   (the parenthesised alias list is the match's related ids, e.g. GHSA ids from grype's
   `relatedVulnerabilities[]`; omit it when there are none), deduped by CVE, package and image: only true repeats (the same CVE in the same package of
   the same image, e.g. across layers) collapse to one entry. The same CVE in two packages of
   one image (e.g. `libssl` and `libcrypto`) is two entries, and the same CVE in two images is
   two entries, so every entry carries a real package for Step 5.5's `cve` + `package`
   suppression match. Each entry's `severity` is the highest among the matches it collapses, and the
   record's severity is the highest of its entries. `/security-fix` files only the Critical entries.
4. **Record** them as rule `image-cve` (tier 1) via Step 6 (`$RUN_ID` is the `databaseId` of the
   run from step 1). Diff/resolve is Step 7 and works per rule record like every other rule: when
   later reports no longer contain any qualifying CVE the `image-cve` record is absent and resolves;
   while some remain, the shrinking `detail.count`/`findings` list reflects the ones that vanished.
5. **Failure is a skip, never a crash.** If `gh run list` or `gh run download` fails
   (token lacks `actions: read`, 403/404, no successful default-branch run yet, artifact expired or missing
   `image-scan-report`, unparseable JSON, default branch unresolved), count it in `tools_skipped`, name it in the Step 9
   skipped list (e.g. `image-scan artifact`), set an **inconclusive** note for the artifact
   (Step 5's staleness check still runs), and continue — never abort the scan. A skipped run produces no
   `image-cve` findings and resolves no existing findings: when this step is skipped,
   carry the prior `image-cve` finding forward unchanged (omit it from the resolve set in Step 7).

### 3.7 dependency-scan artifact — lockfile CVEs (`osv-cve`)

Repos scan their own lockfiles in `.github/workflows/dependency-scan.yml` (schedule +
`workflow_dispatch`; contract in `references/dependency-scan-workflow-template.md`),
which uploads the artifact `dependency-scan-report` holding one osv-scanner JSON report,
`osv-report.json`. The workflow never fails on findings, so a green run says nothing about
CVEs — this step reads the report. It is the **only** source of `osv-cve` findings: the skill
does not scan the checkout's lockfiles itself. The rule, fingerprint
(`security-osv-cve-{repo-slug}-{YYYY-Www}`) and entry shape are unchanged, so findings already
in the store dedupe. A repo with no `dependency-scan.yml` gets no `osv-cve` findings until its
add-the-workflow task merges; Step 5's `posture-cve-scan-missing` queues that task.

1. **Find the latest successful default-branch run.** If the repo has no `dependency-scan.yml`, this step
   is **skipped, not empty**: count it in `tools_skipped`, name it in the Step 9 skipped list
   (`dependency-scan artifact: no workflow`), produce no entries, and keep every existing
   `osv-cve` finding — never resolve one because the workflow is missing (Step 5's
   `posture-cve-scan-missing` handles the posture side). Only runs on the default branch are read,
   never a pull request branch's run:
   ```bash
   DEFAULT_BRANCH=$(gh repo view "$REPO" --json defaultBranchRef --jq .defaultBranchRef.name)
   gh run list --repo "$REPO" --workflow dependency-scan.yml --branch "$DEFAULT_BRANCH" --status success \
     --limit 1 --json databaseId,createdAt,conclusion
   ```
   If the default branch cannot be resolved (the command fails or prints nothing), treat this step as
   skipped and set the inconclusive note. `gh run list --branch ""` applies no filter, so never run unfiltered.
   With no successful default-branch run yet, the read is a skip that resolves no existing findings (item 5).
2. **Download the artifact into a temp dir** — never in the repo:
   ```bash
   DEP_DIR="$TOOLS_DIR/dependency-scan-report"
   gh run download "$RUN_ID" --repo "$REPO" --name dependency-scan-report --dir "$DEP_DIR"
   ```
3. **Extract entries** from `$DEP_DIR/osv-report.json` (osv-scanner's JSON report format):
   every vulnerability in `results[].packages[]` whose severity is `High` or `Critical`
   (`groups[].max_severity` / `database_specific.severity`) **and** that has a fixed version
   (`affected[].ranges[].events[].fixed`) becomes one entry
   `{file: <lockfile path>, line: 0, description: "<CVE id> (<alias>, ...) <package>@<version> (fixed in <fixed version>)"}`,
   e.g. `CVE-2026-139877 (GHSA-f763-mv98-7rv9) mysql2@3.24.4 (fixed in 3.25.0)`; the parenthesised
   list holds the vulnerability's `id` plus its `aliases[]`, minus the chosen CVE id (so
   `{id: GHSA-x, aliases: [CVE-y]}` yields `CVE-y (GHSA-x) ...`), and is omitted when that leaves none.
   Unfixable and lower-severity vulnerabilities are not recorded. The CVE id is the `CVE-*` entry of
   the vulnerability's `aliases` (fall back to its `id` when none), so every entry carries a
   real CVE and package for Step 5.5's `cve` + `package` match; the other aliases ride along in
   the description so a suppression keyed on any of those ids still matches.
4. **Record** them as rule `osv-cve` (tier 1) via Step 6. Diff/resolve is Step 7, per rule record.
5. **Failure is a skip, never a crash.** If `gh run list` or `gh run download` fails (token lacks
   `actions: read`, 403/404, no successful default-branch run yet, artifact expired or missing
   `dependency-scan-report`, unparseable JSON, default branch unresolved), count it in `tools_skipped`, name it in the
   Step 9 skipped list (`dependency-scan artifact`), set an **inconclusive** note for the artifact
   (Step 5's staleness check still runs), and continue. A skipped read produces no entries and must
   **not** resolve existing `osv-cve` findings that only this step could confirm.

### 3.8 SAST artifact — static-analysis results (`sast-finding`)

A repo's CI may run a recognised SAST tool (CodeQL, Semgrep, ...) and upload its SARIF 2.1.0
output as a named artifact. This step reads that artifact; no scanner binary is downloaded. The
"recognised tool and named SARIF artifact" decision lives only in the shared pure function
`detectSastInCi` in `scripts/sast-detect.ts` (the recognised-tool list is there and nowhere
else); this step and Step 5's `posture-sast-scan-missing` both use it.

1. **Find the workflow and its latest successful run.** Pass the repo's `.github/workflows/*.y*ml`
   text to `detectSastInCi` one file at a time: join the files with a line holding only `---`
   between each pair, so the tool and the named SARIF upload must sit in the same workflow file
   (a CodeQL workflow plus a separate Trivy SARIF upload is not SAST). When it returns false, skip this
   step quietly (Step 5 handles the posture side). Otherwise take the workflow file that uploads
   the SARIF artifact and its artifact `name:`:
   Pin the listing to the default branch: a diff-aware PR-branch run covers only changed files, so
   ingesting it would let Step 7 resolve open `sast-finding` records for code it never scanned.
   ```bash
   DEFAULT_BRANCH=$(gh repo view "$REPO" --json defaultBranchRef --jq .defaultBranchRef.name)
   gh run list --repo "$REPO" --workflow "$SAST_WORKFLOW" --branch "$DEFAULT_BRANCH" \
     --status success --limit 1 --json databaseId,createdAt,conclusion
   ```
2. **Download the artifact into a temp dir** — never in the repo:
   ```bash
   SAST_DIR="$TOOLS_DIR/sast-report"
   gh run download "$RUN_ID" --repo "$REPO" --name "$SAST_ARTIFACT" --dir "$SAST_DIR"
   ```
3. **Ingest.** Run `bun "${CLAUDE_PLUGIN_ROOT}/scripts/sast-ingest.ts" "$SAST_DIR" "$SCAN_ROOT"`. It
   prints `{status, reason?, findings[], droppedBelowTier}`. Each SARIF result is mapped to a catalog
   class (`references/security-class-catalog.yml`) by its rule's CWE tags, then by OWASP tags
   against `sast-mapped` classes. A contract `sast_class_overrides` entry (tool rule id to class id)
   wins over tag mapping. An unmapped result falls back to the generic class `sast-unmapped`
   and keeps the tool's own rule id. Severity is the tool's own (`security-severity` score, else
   SARIF `level`); the scan never rescales it. A result whose class is below the default
   precision tier (`medium` and `opt-in` classes) is dropped unless the contract lists the class
   under `precision_opt_in`.
4. **Record** the entries as rule `sast-finding` (tier 1) via Step 6, each
   `{file, line, description: "<tool rule id>: <message> [<class id>]"}`. Diff/resolve is Step 7.
5. **Failure is a skip, never a crash.** If `gh run list` or `gh run download` fails (token lacks
   `actions: read`, 403/404, no successful run yet, artifact expired or missing, unparseable SARIF,
   `status: "skipped"` from the script), count it in `tools_skipped`, name it in the Step 9 skipped
   list (`sast artifact`), set an **inconclusive** note for the artifact (Step 5's staleness check
   still runs), and continue. A skipped read produces no `sast-finding` entries and must **not** resolve existing
   ones: carry the prior `sast-finding` record forward unchanged (omit it from the Step 7 resolve set).

---

## Step 4: Tier 2 — LLM-Driven Security Questions

These are judgment-based Read/Grep passes — no binaries. **The questions are the security entries kept
in Step 2.5, all of them, once each.** This step does not restate them: it says how to ask, which
script helps and which `rule` each one records. For every question:

1. **Find candidates.** Grep for the places the entry could apply to in code that ships. Leave out
   tests, fixtures, examples and vendored or generated paths. A match is a candidate, never a finding.
2. **Confirm by reading.** Read the code path from the entry point to the candidate, including where a
   route is registered and what middleware runs for it, and judge it by the entry's `statement`.
   Repo-specific facts (public routes, sweep tests, by-design behaviour) come from
   `.shipwright/security.yml` and the Security model and Not vulnerabilities sections of `SECURITY.md`.
3. **Record or drop.** Record a confirmed problem in the finding-record shape (Step 6). Drop everything
   else, including what you cannot confirm: never record a "might be" finding. Security-fix files the
   recorded ones as tasks.
4. **Tally every drop** as `{"entry": "<entry id>", "reason": "<reason>"}`, for Step 8. `reason` is one
   of these and never free text; the tally holds no code and no value:

   | `reason` | The candidate was dropped because |
   |---|---|
   | `declared_public` | the contract or `SECURITY.md` declares the route public |
   | `check_present` | the protection is there: guard, sweep test, constant-time compare, redaction, escaping, timeout |
   | `by_design` | `SECURITY.md` lists the behaviour as by design, or the reason is recorded next to it |
   | `not_sensitive` | the value is not a secret, or the input is not from outside |
   | `not_reachable` | the code does not run in production |
   | `already_reported` | another check of this run records it |
   | `unconfirmed` | reading the code did not settle it |

**Never copy a secret value** into a finding, the tally or your output; name the variable and the line.

**Security contract (run first).** Before any check below, run the contract assessor from the
repo root (the Step 2 working directory; read-only):
```bash
bun "${CLAUDE_PLUGIN_ROOT}/scripts/security-contract-gaps.ts" "$PWD"
```
It prints JSON (`status`, `usingDefaults`, `findings`, `skippedChecks`, `errors`). Keep it for
Step 5 item 6. When `status` is `valid`, run the checks below with the contract's declarations
and skip every check named in `skippedChecks`. The `access-control review (...)` entries name a
limited input, not the whole review: still run item 1, using discovered route files when
`auth.route_sources` is absent and exempting no route when `auth.public_routes` is absent, and list
those entries in the Step 9 summary. Otherwise run **every** check with best-practice
defaults from `references/security-class-catalog.yml` (routes require authentication unless
declared public; cookies carry `Secure`, `HttpOnly` and `SameSite`; secret handling is not
lenient on decrypt failure). Never abort on contract content.

1. **Access-control review (OWASP A01, contract-driven).** Asks `authn_authz_boundary`. Replaces the old single
   `authz-missing-check` heuristic. Run the review helper from the repo root (read-only):
   ```bash
   bun "${CLAUDE_PLUGIN_ROOT}/scripts/security-access-control.ts" "$PWD"
   ```
   It prints JSON: `severity` (`high` when the contract declares `auth.model`, `medium` when only
   defaults drove the check), `defaultPolicy`, `routeSources` (the contract's `auth.route_sources`, else
   discovered route files), `routeFiles`, `candidates` (best-effort route declarations, a hint and
   never a verdict), `publicRoutes`, `findings` (decided mechanically), `customRulePrompts` and
   `sweepAdoptionProposal`. With no contract the best-practice default applies (deny unless declared
   public) and the missing-contract finding from the assessor is also recorded.

   Route enumeration cannot be fully mechanical across frameworks, so **read each route-source file
   against the contract**: ask the entry of each route, with `auth.model` and `auth.public_routes`. Every
   route you read is a candidate: record it or tally why it was dropped.
   - **`access-control-undeclared-route`**: a route that is neither covered by the declared auth model
     nor listed in `auth.public_routes`. **Verify every claim before recording it** (the pre-filing
     verification pattern `security-fix` uses; see `references/pre-filing-verification.md`):
     ```bash
     bun "${CLAUDE_PLUGIN_ROOT}/scripts/security-access-control.ts" --verify "$PWD" "<file>" "<route>" "<line>"
     ```
     Exit 0 means the file is a route source, the route is declared there and it is not public. A claim
     that exits non-zero is dropped, never recorded. The script does not look for a guard: the reading in
     "Confirm by reading" does.
   - **`access-control-sweep-missing`**: when the contract lists `auth.sweep_tests`, each route module with
     no sweep test beside it (helper `findings`). When none are listed, record no finding and offer
     `sweepAdoptionProposal` as a fix option on the other access-control findings. A sweep test beside a
     module is not proof: a route it does not really cover is judged by the entry like any other.
   - **`access-control-custom-rule`**: evaluate each `customRulePrompts` entry as a free-text review
     prompt against the route sources; record each violation as a review-routed finding.

   Every finding carries the catalog class (`access-control-gap`), evidence (file and route), the class's
   `fix_options` from `references/security-class-catalog.yml` with a recommended option, and the severity
   above. Route model-judged findings `review`; never mark one `auto` unless the catalog marks the chosen
   fix option mechanical.

   **`authz-missing-check` compatibility.** The legacy id stays valid: existing open findings and
   suppressions keyed on it keep working, `security-fix` still routes it, and new access-control findings
   use the `access-control-*` ids above. Do not record new `authz-missing-check` findings.
2. **Hardcoded credentials.** Ask `hardcoded_secrets` and record `hardcoded-credential`. Drop what
   betterleaks already reported (`already_reported`).
3. **Every other security entry.** Ask each remaining entry and record its problems under one rule:

   | Entry | `rule` |
   |---|---|
   | `constant_time_secret_comparison` | `secret-weak-compare` |
   | `secrets_in_logs` | `secret-in-log` |
   | `authorization_single_home` | `authorization-gap` |
   | `credentialed_client_single_home` | `credential-outside-client` |
   | `least_privilege_tokens` | `over-broad-grant` |
   | `webhook_signature_verification` | `webhook-unverified` |
   | `injection_at_trust_boundary` | `injection-risk` |
   | `external_text_is_data` | `untrusted-text-in-prompt` |
   | `workflow_job_timeout` | `workflow-job-timeout` |
   | an entry the project added | `question-<entry id, with - for _>` |

   Severity is the entry's. End each `description` with the entry id in brackets, e.g.
   `[secrets_in_logs]`; Step 5.5 matches suppressions on it.

---

## Step 5: Tier 3 — Posture Checks

Presence/configuration checks, each recorded as a finding when **absent/misconfigured**:

1. **`SECURITY.md` present.** Check for `SECURITY.md` at the repo root (or `.github/SECURITY.md`).
   If absent, record a finding (`rule: posture-security-md-missing`). If present, also verify
   it contains both a `## Security model` heading and a `## Not vulnerabilities` heading
   (case-insensitive match); if either is missing, record the same finding
   (`rule: posture-security-md-missing`) naming the missing section(s) in its detail.
2. **SBOM present.** Confirm Tier 1's syft step produced `sbom.cyclonedx.json`. If syft was
   skipped (fallback) or produced no SBOM, record a finding (`rule: posture-sbom-missing`),
   noting whether the cause was a syft download failure.
3. **Branch protection present.** Read protection from the get-a-branch and
   get-rules-for-a-branch endpoints (never the admin-only `/protection` endpoint):
   ```bash
   gh api "repos/{org}/{repo}/branches/{default-branch}" 2>/dev/null   # .protected, .protection
   gh api "repos/{org}/{repo}/rules/branches/{default-branch}" 2>/dev/null   # rulesets
   ```
   The branch is protected if `.protected` is true or the rules list is non-empty. If both
   report unprotected, record a finding (`rule: posture-branch-protection-missing`). If a call
   fails for lack of token/permission (not a genuine "unprotected" signal), record it as an
   **inconclusive** posture note, not a confirmed finding — do not assert "unprotected" when
   you merely couldn't check.
4. **Image-scan posture.** Applies **only if the repo publishes images**: a lightweight
   judgment check — the repo has at least one `Dockerfile` (outside `node_modules/`,
   `worktrees/`, test fixtures) **and** a workflow under `.github/workflows/` that builds and
   pushes it (`docker/build-push-action` with `push: true`, `docker push`, or an equivalent
   publish step to GHCR/Docker Hub/ECR). Dockerfiles that are only used for local dev or CI
   are not publishing. A repo that publishes no images produces **none** of the three
   rules below — no finding and no inconclusive note.
   - **`posture-image-scan-missing`**: the repo publishes images but
     `.github/workflows/image-scan.yml` does not exist.
   - **`posture-image-scan-stale`**: the workflow exists and the **Workflow staleness check**
     (end of this step) returns `stale` for `image-scan.yml`.
   - **`posture-image-scan-grype-pin`**: the workflow's `env` `GRYPE_VERSION` (read from
     `.github/workflows/image-scan.yml`) differs from the current pin in
     `references/image-scan-workflow-template.md` (its `GRYPE_VERSION=` line). Report both
     versions. A workflow with no readable `GRYPE_VERSION` is also a finding (unpinned).
5. **Dependency-scan posture.** Applies **only if the repo has dependency manifests** (a
   lockfile or manifest such as `package.json`, `bun.lock`, `go.mod`, `Cargo.toml`,
   `requirements*.txt`, `Gemfile.lock`, outside `node_modules/`, `worktrees/`, test fixtures);
   otherwise produce neither rule below.
   - **`posture-cve-scan-missing`**: no `.github/workflows/dependency-scan.yml`, unless a
     `status: met` entry in `.shipwright/suppressions.yml` names a scheduled CI job that scans the
     dependencies and that job's proof holds. A scanner that merely appears in a workflow does not
     waive it, and neither does Renovate or Dependabot. The finding's one entry has
     `file: ".github/workflows/dependency-scan.yml"`, `line: 0`, which is the `path` a suppression
     matches. Check the entry with the script, never by judgment:
     ```bash
     bun "${CLAUDE_PLUGIN_ROOT}/scripts/dependency-scan-proof.ts" --repo "$REPO" --root "$PWD"
     ```
     It prints `{status, reason, error?}`:

     | `status` | Do |
     |---|---|
     | `none` | No `met` entry: record the finding. |
     | `waived` | The job passed in its latest completed default-branch run and its workflow has a `schedule` trigger: no finding. Keep `reason` for the Step 9 summary. The patrol does not read the job's results. |
     | `report` | Record the finding, with `reason` in its description. |
     | `unknown` | CI status could not be read: file nothing. Record no finding, do not resolve an existing one (Step 7), list the rule in Step 8.5's `skipped`, and note `reason` as **inconclusive**. |

     A non-zero exit means the suppressions file is invalid: print the error and record the finding.
   - **`posture-cve-scan-stale`**: the workflow exists and the **Workflow staleness check**
     (end of this step) returns `stale` for `dependency-scan.yml`.

6. **Security contract.** The assessor already ran at the top of Step 4 (read-only; the starter
   it proposes is text for the finding and is never written to the repo). Use its output here.
   - **`posture-security-contract-missing`** (low): no `.shipwright/security.yml`, **or** the file
     is invalid (list the validation `errors` in the description and treat it as no contract).
     Record **one** finding per repo per run whose detail contains the proposed starter contract
     (route-source globs found and the apparent auth mechanism per route group).
   - **`posture-security-contract-incomplete`** (low, routed `review`): a valid contract lacks a
     key a check needs. Name each missing key and the check it limits (for example
     `auth.public_routes` limits the access-control review). Skip only the dependent checks, and list
     each skipped check in the Step 9 summary.
7. **SAST posture.** Uses the same shared predicate as Step 3.8, never a second pattern: write the
   repo's `.github/workflows/*.y*ml` text to `$WORKFLOW_TEXT_FILE` with a line holding only `---`
   between each file (the predicate checks each file on its own) and run
   ```bash
   bun -e 'const {detectSastInCi} = await import(`${process.argv[1]}/scripts/sast-detect.ts`);
     console.log(detectSastInCi(await Bun.stdin.text()))' "${CLAUDE_PLUGIN_ROOT}" < "$WORKFLOW_TEXT_FILE"
   ```
   - **`posture-sast-scan-missing`**: the predicate returns false, so CI either runs no recognised
     SAST tool or runs one without uploading a named SARIF artifact. A repo that runs a tool but
     uploads no named SARIF artifact gets the same verdict as the readiness `sast-scan-ci` detector,
     which calls the same function.
   - **`posture-sast-scan-stale`**: the predicate passes and the **Workflow staleness check**
     (end of this step) returns `stale` for `$SAST_WORKFLOW`, the Step 3.8 artifact workflow.
   `posture-security-md-missing` (item 1) is unchanged and independent of these rules.

8. **CODEOWNERS present.** Check the tracked files for a `CODEOWNERS` file at the repo root, in
   `.github` or in the `docs` directory (the three locations the readiness `codeowners-present`
   check accepts). When none exists, record `posture-codeowners-missing` (severity `low`) with one entry,
   `file: ".github/CODEOWNERS"`, `line: 0`, which is the `path` a suppression matches.

### Workflow staleness check

The one rule behind `posture-image-scan-stale`, `posture-cve-scan-stale` and
`posture-sast-scan-stale`. A workflow is stale when its latest completed default-branch run failed,
or it has no success within 3 days for a daily schedule (14 days otherwise). The script decides;
never judge it yourself.

For each of the three rules that applies, resolve `DEFAULT_BRANCH` as in Step 3.6, set `WORKFLOW`
to the workflow's file name, and run from the repo root:
```bash
LATEST="$TOOLS_DIR/$WORKFLOW.latest.json"
SUCCESS="$TOOLS_DIR/$WORKFLOW.success.json"
gh run list --repo "$REPO" --all --workflow "$WORKFLOW" --branch "$DEFAULT_BRANCH" --status completed --limit 1 --json databaseId,createdAt,conclusion,status > "$LATEST"
gh run list --repo "$REPO" --all --workflow "$WORKFLOW" --branch "$DEFAULT_BRANCH" --status success --limit 1 --json databaseId,createdAt,conclusion,status > "$SUCCESS"
bun "${CLAUDE_PLUGIN_ROOT}/scripts/workflow-staleness.ts" --workflow ".github/workflows/$WORKFLOW" --runs "$LATEST" --runs "$SUCCESS"
```

It prints `{status, reason, thresholdDays}`:

| `status` | Do |
|---|---|
| `stale` | Record the finding with one entry, `file: ".github/workflows/$WORKFLOW"`, `line: 0` (the `path` a suppression matches), and `reason` as its description. |
| `fresh` | No finding. |
| `unknown` | Record no finding, do not resolve an existing one (Step 7), list the rule in Step 8.5's `skipped`, and note `reason` as **inconclusive**. |

When the default branch cannot be resolved, do not run the commands and treat the result as `unknown`
(`gh run list --branch ""` applies no filter, so never run unfiltered).

A skipped artifact read (Steps 3.6 to 3.8) does not decide this. A workflow that never succeeded or
whose artifact expired has nothing to read and may well be stale, so run the check anyway; only an
`unknown` result makes the rule inconclusive. A listing that fails for lack of token or permission
gives `unknown`: never assert "stale" when you couldn't check.

---

## Step 5.5: Apply Suppressions

Runs once, after Tier 1-3 have produced their raw findings and before any of them becomes a
Step 6 record. Suppressions are human-reviewed entries in `.shipwright/suppressions.yml` in
the **scanned repo** (schema: `references/suppressions-schema.md`). This is in addition to,
not a replacement for, the tool-native handling that already ran: `.betterleaksignore`
(betterleaks) and `.github/zizmor.yml` (Step 3.5a) are unchanged.

1. **Build the candidate list.** For each finding from the image-scan artifact (Step 3.6), the dependency-scan artifact (Step 3.7), the Tier 2
   access-control and item 3 findings (Step 4), the Step 3.8 SAST results and the Tier 3
   posture checks, emit one object with the suppression `rule` and its match-key fields
   (never a line number):

   | Scanner rule | Suppression `rule` | Match-key fields |
   |---|---|---|
   | `osv-cve` | `osv` | `cve`, `package` |
   | `image-cve` | `grype` | `cve`, `package` |
   | `posture-*` | `posture` | `path` |
   | `access-control-*`, `sast-finding` | `contract` | `class` (catalog class id), `path` |
   | the Step 4 item 3 rules | `contract` | `class` (the security entry id), `path` |

   `osv-cve` entries (Step 3.7) use the `osv` rule and `cve` + `package`
   keys, so one `osv` suppression covers every lockfile entry for that CVE and package.

   **Aliases.** Put the advisory's other ids in each candidate's `aliases` array: osv
   `{id} ∪ aliases[]` minus the candidate's `cve` (the `id` is usually the GHSA or GO id, so
   never drop it); for `image-cve`, grype's `relatedVulnerabilities[].id` minus `cve`. For `osv` and `grype` an entry's `cve` matches the candidate's `cve` or any alias
   (case-insensitive), so an entry keyed on a CVE id also hides the same advisory reported
   as a GHSA or GO id, and vice versa. `package` stays an exact compare.

   `image-cve` has no schema of its own; the `grype` rule (same Grype CVE + package match
   key) is reused, so one `grype` entry suppresses the CVE+package in published images and in
   an open `grype-cve` record that `/security-fix` re-checks. Each deduped image-cve entry (one per CVE + package + image) is its own candidate,
   so suppressing one package never hides the same CVE in another package.

   Findings from rules with no suppression schema (betterleaks, zizmor,
   hardcoded-credential) are not candidates and pass through unchanged.
2. **Filter.** Write the candidates to a temp JSON array and run the shared script from the
   repo being scanned:
   ```bash
   bun "${CLAUDE_PLUGIN_ROOT}/scripts/suppressions.ts" --filter .shipwright/suppressions.yml candidates.json
   ```
   It prints `{kept, suppressed, expired}`. A missing suppressions file is valid (nothing
   suppressed). A non-zero exit means the file is invalid — print the error, treat it as
   "no suppressions applied", and note it as a skipped-tool-style gap; never
   abort the scan.
3. **Drop suppressed findings here.** Every finding in `suppressed` is removed before Step 6:
   it gets no finding record, is never recorded (Step 8). Step 7's "open in the store but absent this run ⇒
   resolved" logic covers a finding that becomes suppressed on a later run.
4. **Track the counts** for Step 9: `suppressed_count` = `suppressed.length`, and the
   `expired` entries (rule, match key, `expires`). Expired entries stop suppressing, so their
   findings stay in `kept` and surface normally.

---

## Step 6: Finding-Record Shape

zizmor findings reach this step only after passing the Step 3.5a suppression filter —
anything matching an accepted-risk entry in `.github/zizmor.yml` was already dropped and
never gets a record here.

Group the findings by rule: one record per rule per repo per ISO week. Each record is one
`PatrolFinding` in the task store — all finding detail lives there, never in a repo file:

```json
{
  "fingerprint": "security-{rule}-{repo-slug}-{YYYY-Www}",
  "status": "open",
  "detail": {
    "rule": "<gitleaks-secret | osv-cve | image-cve | zizmor-lint | authz-missing-check | access-control-undeclared-route | access-control-sweep-missing | access-control-custom-rule | hardcoded-credential | secret-weak-compare | secret-in-log | authorization-gap | credential-outside-client | over-broad-grant | webhook-unverified | injection-risk | untrusted-text-in-prompt | workflow-job-timeout | question-<entry> | posture-security-md-missing | posture-security-contract-missing | posture-security-contract-incomplete | posture-image-scan-missing | posture-image-scan-stale | posture-image-scan-grype-pin | posture-cve-scan-missing | posture-cve-scan-stale | sast-finding | posture-sast-scan-missing | posture-sast-scan-stale | posture-codeowners-missing | ...>",
    "tier": "1 | 2 | 3",
    "severity": "critical | high | medium | low",
    "count": 0,
    "findings": [{ "file": "<path>", "line": 0, "description": "<CVE id, secret rule, ...>" }]
  }
}
```

For CVE rules (`osv-cve`, `image-cve`) the description is
`<CVE id> (<alias>, ...) <package>@<version> (fixed in <fixed version>)`, e.g.
`CVE-2026-139877 (GHSA-f763-mv98-7rv9) mysql2@3.24.4 (fixed in 3.25.0)`. The task store keeps
the ids only here, and `/security-fix` Step 3.5 parses the parenthesised aliases back out. Omit
the parentheses when the advisory has no aliases.

`image-cve` entries also carry their own `severity` (`critical` or `high`), which `/security-fix`
reads to pick the Critical ones; it stays out of the description.

The `fingerprint` is **repo-namespaced** (`security-{rule}-{repo-slug}-{YYYY-Www}`) exactly as
described in Step 2 — it is the collision-safe finding identifier and `/security-fix` reuses
it as the task id.

---

## Step 7: Diff Against the Store

Load prior state from the task store (read-only; works in `--dry-run` too):

```bash
bun "${CLAUDE_PLUGIN_ROOT}/scripts/cron-run-recorder.ts" prior --cron "$CRON_ID" --repo "$REPO" \
  --legacy-shape security-patrol-ledger
```

It prints `{latest, findings, imported}`; `findings` are this repo's PatrolFindings for the
cron. Classify each Step 6 record by its `fingerprint`:

- **New**: no PatrolFinding with that fingerprint.
- **Regressed**: one exists and *either* its `status` was `resolved`, *or* it was `open` and
  the current `detail.count` is greater than the stored `detail.count`.
- **Unchanged**: `open` and the count has not grown. Reflected only in summary counts.
- **Resolved**: stored `open` but absent from this run (a finding that became suppressed
  lands here too; so does an `image-cve` record whose CVEs have all vanished from a later
  `image-scan-report`, but not when Step 3.6 was skipped; a `sast-finding` record is likewise kept when Step 3.8 was skipped; an `osv-cve` entry seen only via the dependency-scan artifact is likewise kept when Step 3.7 was skipped, including when the repo has no `dependency-scan.yml`; a `posture-cve-scan-missing` record is likewise kept when Step 5's proof check returned `unknown`; a `posture-image-scan-stale`, `posture-cve-scan-stale` or `posture-sast-scan-stale` record is likewise kept when Step 5's Workflow staleness check returned `unknown`). Re-send it with `status: "resolved"` so the next run can detect a regression.

**Open `grype-cve` records.** They come from the local Grype scan this skill used to run, so no
run reports them again; the dependency report replaces them. Whatever the rule above says,
resolve an open `grype-cve` record only when Step 3.7 read the dependency report this run
(downloaded and parsed `osv-report.json`). Otherwise it is held: do not send it at all, and
never mark it resolved. That covers a repo with no `dependency-scan.yml`, including one waived
by a `met` entry. `image-cve` records follow Step 3.6 and are not affected.

### One-time legacy import (the only place the legacy state files are touched)

The `--legacy-shape security-patrol-ledger` flag above is the one-time import (PCR-2.1). When
the store has no run for this cron+repo yet, the recorder reads the agent-local
`state/security-patrol-ledger.json`, keeps only entries for this repo (other repos' entries are
ignored), posts them as PatrolFindings, and deletes the file after both posts succeed — a
failed post leaves it for a retry. The old `state/security-patrol-last-run.json` marker is
superseded by the recorded run. This skill never reads or writes either file directly and
never creates them.

---

## Step 8: Record the Run

Skip this step if `--dry-run` was passed (dry runs record nothing). `--summary` alone does
**not** skip it.

1. Write the result file **outside the repo**, in a temp dir:
   ```bash
   RESULT="$(mktemp -d)/security-result.json"
   ```
   Content: `{"outcome": "ok", "metrics": {"new": N, "regressed": N, "unchanged": N,
   "resolved": N, "suppressed": N, "tools_skipped": N}, "findings": [<Step 6 records for
   new/regressed/unchanged, plus resolved ones>]}`. Use `"outcome": "no_op"` when nothing
   new, regressed or resolved.

   **Add the drop counts to `metrics`.** Write Step 4's tally to a temp file outside the repo as
   `{"recorded": <Tier 2 problems recorded>, "dropped": [{"entry": "...", "reason": "..."}]}` and merge
   the script's output into `metrics` unchanged (`candidates`, `dropped` and one `dropped.<reason>`
   number per reason):
   ```bash
   bun "${CLAUDE_PLUGIN_ROOT}/scripts/security-drops.ts" "$TALLY"
   ```
   The script copies only numbers and fixed reason names, so no secret value can reach the run record. If
   it fails, record the run without these counts and say so in the summary.
2. Record one run:
   ```bash
   bun "${CLAUDE_PLUGIN_ROOT}/scripts/cron-run-recorder.ts" record --cron "$CRON_ID" --repo "$REPO" \
     --commit "$(git rev-parse HEAD)" --result "$RESULT" --legacy-shape security-patrol-ledger
   ```
3. Delete the temp result and tally files.

Findings are upserted by fingerprint, so a re-run in the same week is idempotent.

---

## Step 8.5: Close Tasks Whose Rule No Longer Fires

Runs after a scan that reached Step 8 (pass `--dry-run` through to the script under `--dry-run`,
which then only lists what would close). `/security-fix` files one task per rule
(`security-{rule}-{repo-slug}-{YYYY-Www}`), so the key is the **rule**, not the weekly
fingerprint: a rule still firing this week keeps last week's task open. Write the scan report
outside the repo:

- `reported`: the `detail.rule` of every Step 6 record of this run, except an `image-cve` record
  with no `severity: critical` entry. `/security-fix` files only the Critical entries, so once those
  are gone its task has nothing left to fix. The record itself stays `open` (Step 7).
- `skipped`: always `gitleaks-secret` and `hardcoded-credential` (a leaked credential still needs
  rotating after it is gone from the code), plus the rules of every check that did not run to
  completion this run, so their tasks stay open. A Tier 1 tool in `tools_skipped`: betterleaks → `gitleaks-secret`,
  zizmor → `zizmor-lint`, syft → `posture-sbom-missing`; a skipped or unreadable artifact: Step
  3.6 → `image-cve`, `posture-image-scan-grype-pin`; Step 3.7 (including no `dependency-scan.yml`) →
  `osv-cve`, `grype-cve`; Step 5's dependency-scan proof returning `unknown` →
  `posture-cve-scan-missing`; Step 3.8 → `sast-finding`. An `unknown` Workflow staleness check →
  its `posture-*-scan-stale` rule. A Tier 2
  check switched off by a principle or skipped by the contract assessor → its rules
  (`hardcoded-credential`, `authz-*`, `access-control-*`, or the entry's rule in the Step 4 item 3 table). Any posture
  check left **inconclusive** → its rule. When unsure whether a check ran fully, list its rule;
  `["*"]` closes nothing.
- **Blocked `grype-cve` tasks stay open.** No scan reports `grype-cve` any more, so once Step 3.7
  reads the report the script would also cancel a task waiting for a person's review. Run the query
  below; unless it prints exactly `0` (a blocked task exists, or the query failed), add `grype-cve` to
  `skipped` even though the report was read. The hold ends by itself: once that task is unblocked or
  closed, the next scan that reads the report closes what is still unstarted. The Step 7 records
  resolve either way.

```bash
curl -sf -G -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" "$SHIPWRIGHT_TASK_STORE_URL/tasks" \
  --data-urlencode "repo=$REPO" -d idPrefix=security-grype-cve- -d status=blocked -d limit=1 |
  jq '.tasks | arrays | length'
```

```bash
CLOSE="$(mktemp -d)/security-close.json"
# {"scan": "security-scan", "outcome": "ok", "reported": [...rules], "skipped": [...rules]}
bun "${CLAUDE_PLUGIN_ROOT}/scripts/patrol-close.ts" --patrol security --repo "$REPO" --report "$CLOSE"
```

The script cancels only a security task nobody has started (never a claimed, in-progress or
PR-open one) and prints `closed`. A non-zero exit closed nothing: note it in the summary and carry
on; it never fails the scan. Delete the temp file.

---

## Step 9: Print Summary

Print a summary only — no file is written. Cron runs post this to a channel where nobody can
reply in the moment, so **cap the final response at 3-5 lines**: a status line, the counts,
and a hint. The full detail stays in the store's PatrolFindings — never repeat it here.

```
SECURITY SCAN COMPLETE — {org/repo} ({YYYY-Www}): {N} new, {M} regressed (suppressed: {N}) (dropped: {N} of {N} candidates)
Tools run: {N} / 6 incl. image-scan, dependency-scan and sast artifacts (skipped: {list})
{If tasks closed: "Closed {N} unstarted tasks whose rule no longer fires."}  {If new/regressed: "Next: /security-fix --repo {org/repo} to route findings."}  {If zero: "✓ No new or regressed findings."}
{If expired suppressions: "Expired suppressions: {N}."}
{If Step 3.7 read no dependency report and Step 5's proof was not `waived`: "Dependencies were not checked ({no dependency-scan.yml | dependency report unreadable})."}
{If Step 5's proof was `waived`: "Dependency scanning is covered by job {job} in {workflow}; the patrol does not read its results."}
{If it was `unknown`: "Dependency-scan proof unreadable (job {job} in {workflow}): nothing filed."}
{If Step 3.1 printed its notice: ".gitleaks.toml is not read: carry its allowlist over to .betterleaks.toml (https://github.com/app-vitals/shipwright/blob/main/docs/migration.md), or values it allowed are filed as leaked."}
{If a contract check was skipped: "Contract: {missing | incomplete | invalid}; skipped checks: {list}."}
{If --dry-run: "Dry run — nothing recorded."}  {Else: "Recorded to the task store."}
```

---

## Constraints (Do Not Violate)

- **`--repo` is required.** No fallback to the current directory or a repo list.
- **No code changes.** This skill reads, runs read-only scanners, and records to the task
  store only. It writes **no finding to any repo path** — no report file, nothing under the
  project tree. The only local files are transient tool artifacts staged under `$TOOLS_DIR` /
  a temp dir (`secrets-report.json`, which holds no secret value,
  `sbom.cyclonedx.json`, `zizmor-report.json`, the downloaded `image-scan-report` artifact
  (`$TOOLS_DIR/image-scan-report/`) and `dependency-scan-report` artifact (`$TOOLS_DIR/dependency-scan-report/`), never in the repo, the Step 8 result file), never committed.
- **Findings live in the store.** All finding detail is held in `PatrolFinding`; the
  hand-off to `/security-fix` is the store, not a file.
- **No git operations.** Do not commit, branch, or stage anything.
- **No PR creation.** `security-scan` never creates PRs or tasks — routing findings into
  task-store tasks belongs to `/security-fix`.
- **A failed image-scan artifact read never aborts the scan.** Missing run, missing artifact
  or a permission failure is a skip (`tools_skipped`, inconclusive artifact note) and must not
  resolve existing `image-cve` findings.
- **A failed dependency-scan artifact read never aborts the scan.** Same rules as the image-scan
  read: a skip, an inconclusive artifact note, and no resolving of existing findings.
- **A failed SAST artifact read never aborts the scan.** Same rules as the other artifact reads: a
  skip, an inconclusive artifact note, and no resolving of existing `sast-finding` findings.
- **No tool aborts the scan.** Every Tier 1 tool has a per-tool fallback: a failed download or
  checksum skips only that tool's findings, notes the gap in the summary, and the scan
  continues.
- **Never ship a fabricated checksum.** Every Tier 1 checksum must match the vendor's published
  SHA256 for the exact pinned version. An unverified-but-plausible hash defeats checksum
  verification — treat an unverifiable tool as unavailable (fallback) instead.
- **Trivy stays excluded.** Do not reintroduce Trivy (GHSA-69fq-xp46-6x23) without an explicit
  security review; Syft covers the SBOM, and published images are covered by the Grype-based
  image-scan flow (Step 3.6).
- **Never record a finding already suppressed** in `.github/zizmor.yml` (Step 3.5a) or
  `.shipwright/suppressions.yml` (Step 5.5) — it is dropped before Step 6. Expired entries are
  not suppressions: report them in the summary and let their findings through.
- **Repo-namespaced fingerprints, always.** `security-{rule}-{repo-slug}-{YYYY-Www}` — never
  `{rule}-{YYYY-Www}` — so same-week multi-repo runs never collide (the `entropy-fix` task-ID
  collision bug).
- **Confirmed or dropped.** A Tier 2 candidate is recorded only after its code path was read and the
  problem confirmed; every other one is counted by reason, never recorded as a warning.
- **`--dry-run` records nothing.** Everything that would be recorded is printed instead.
