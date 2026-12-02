# Dependency Scan Workflow Template

Copy-from template for `.github/workflows/dependency-scan.yml`: a workflow that runs a pinned
osv-scanner over the repo's lockfiles on a schedule, on pull requests and on demand, and uploads
one report as an artifact. The `security-scan` skill reads that artifact; this file is the
contract between the two. Nothing here is executed from the plugin — copy the workflow into the
target repo. The workflow uses no secrets.

## Contract (what `security-scan` relies on)

| Item | Value |
|---|---|
| Workflow file | `.github/workflows/dependency-scan.yml` |
| Triggers | `schedule` + `pull_request` + `workflow_dispatch` |
| Artifact name | `dependency-scan-report` |
| Report file | `osv-report.json` (one osv-scanner JSON report for the whole repo) |
| Findings behaviour | the workflow **never fails on findings** |
| Secrets | none (default `contents: read` token only) |

- osv-scanner exits 1 when it finds vulnerabilities. The workflow absorbs exit code 1: a report
  with findings is a successful run. Exit 128 (no lockfiles found) is also absorbed and writes an
  empty report. Only infrastructure errors (download, checksum, any other exit code) fail the job.
- The scan covers every lockfile in the checked-out tree (`--recursive`).

## osv-scanner pin

Copies of this template are expected to track this pin. When this repo's
`.github/workflows/dependency-scan.yml` pin changes, update the version and checksum here, then
update copies.

```
OSV_SCANNER_VERSION=2.0.2
OSV_SCANNER_SHA256=3abcfd7126c453a00421487e721b296e0cb68085bd431d6cef60872774170fc8
asset: osv-scanner_linux_amd64
```

The checksum is sha256 of the bare `osv-scanner_linux_amd64` binary and must be re-verified
(download, hash locally, cross-check the vendor's `osv-scanner_SHA256SUMS`) on every bump. Never
substitute an unverified hash.

## Workflow

```yaml
name: dependency-scan

on:
  schedule:
    - cron: "0 6 * * 1" # weekly
  pull_request:
  workflow_dispatch:

permissions:
  contents: read

jobs:
  dependency-scan:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    env:
      OSV_SCANNER_VERSION: "2.0.2"
      OSV_SCANNER_SHA256: "3abcfd7126c453a00421487e721b296e0cb68085bd431d6cef60872774170fc8"
    steps:
      - name: Check out
        uses: actions/checkout@<sha> # pin to the version the repo's other workflows use
        with:
          persist-credentials: false

      - name: Install osv-scanner (pinned, sha256-verified)
        run: |
          set -euo pipefail
          curl -sSfL "https://github.com/google/osv-scanner/releases/download/v${OSV_SCANNER_VERSION}/osv-scanner_linux_amd64" -o "$RUNNER_TEMP/osv-scanner"
          echo "${OSV_SCANNER_SHA256}  $RUNNER_TEMP/osv-scanner" | sha256sum -c
          chmod +x "$RUNNER_TEMP/osv-scanner"

      - name: Scan lockfiles
        run: |
          set -uo pipefail
          mkdir -p dependency-scan-report
          "$RUNNER_TEMP/osv-scanner" scan --recursive --format json \
            --output dependency-scan-report/osv-report.json .
          code=$?
          # 0 = clean, 1 = vulnerabilities found, 128 = no lockfiles: none fail the job.
          case "$code" in
            0|1) ;;
            128) echo '{"results":[]}' > dependency-scan-report/osv-report.json ;;
            *) exit "$code" ;;
          esac

      - name: Upload report
        if: always()
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: dependency-scan-report
          path: dependency-scan-report/osv-report.json
          if-no-files-found: error
```

Pin every `uses:` to a commit SHA like the rest of the repo's workflows.
