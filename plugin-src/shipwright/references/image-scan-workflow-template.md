# Image Scan Workflow Template

Copy-from template for `.github/workflows/image-scan.yml`: a scheduled workflow that scans the
**latest published tag of each container image** with Grype and uploads the reports as an
artifact. The `security-scan` skill reads that artifact; this file is the contract between the
two. Nothing here is executed from the plugin — copy the workflow into the target repo.

## Contract (what `security-scan` relies on)

| Item | Value |
|---|---|
| Workflow file | `.github/workflows/image-scan.yml` |
| Triggers | `schedule` + `workflow_dispatch` |
| Artifact name | `image-scan-report` |
| Report files | one Grype JSON report per image, named `grype-<image>.json` |
| Findings behaviour | the workflow **never fails on findings** |

- `<image>` is the short image name (last path segment, no registry, no tag), e.g.
  `ghcr.io/acme/widget-api` → `grype-widget-api.json`.
- The scan target is the **latest published tag** of each image, not a branch build.
- Grype always exits 0 on findings: do **not** pass `--fail-on`. A report with matches is a
  successful run. Only infrastructure errors (auth, pull, download, checksum) fail the job.

## Grype pin

Copies of this template are expected to track this pin. When this repo's
`.github/workflows/image-scan.yml` pin changes, update the version and checksum here, then update
copies.

```
GRYPE_VERSION=0.116.0
GRYPE_SHA256=40aff724297312f91ea390d003bed8d8651c74cc7f5b26732db80b3a408d2fc5
asset: grype_0.116.0_linux_amd64.tar.gz
```

The checksum is sha256 of the `linux_amd64` tarball and must be re-verified (download, hash
locally, cross-check the vendor's `grype_<version>_checksums.txt`) on every bump. Never
substitute an unverified hash.

## Workflow

```yaml
name: image-scan

on:
  schedule:
    - cron: "0 5 * * *" # daily, 05:00 UTC (an hour before the security patrol reads the report)
  workflow_dispatch:

permissions:
  contents: read
  packages: read # ghcr variant; drop for artifact-registry

jobs:
  image-scan:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    env:
      GRYPE_VERSION: "0.116.0"
      GRYPE_SHA256: "40aff724297312f91ea390d003bed8d8651c74cc7f5b26732db80b3a408d2fc5"
      # One image per line, without a tag.
      IMAGES: |
        ghcr.io/OWNER/IMAGE_A
        ghcr.io/OWNER/IMAGE_B
    steps:
      # --- registry auth: keep exactly ONE variant (see below) ---

      - name: Install Grype (pinned, sha256-verified)
        run: |
          set -euo pipefail
          curl -sSfL "https://github.com/anchore/grype/releases/download/v${GRYPE_VERSION}/grype_${GRYPE_VERSION}_linux_amd64.tar.gz" -o "$RUNNER_TEMP/grype.tar.gz"
          echo "${GRYPE_SHA256}  $RUNNER_TEMP/grype.tar.gz" | sha256sum -c
          tar -xz -f "$RUNNER_TEMP/grype.tar.gz" -C "$RUNNER_TEMP" grype

      - name: Scan latest published tag of each image
        run: |
          set -euo pipefail
          mkdir -p image-scan-report
          for image in $IMAGES; do
            name="${image##*/}"
            # Latest published tag: resolve with the registry's own tooling
            # (e.g. `gh api` for ghcr, `gcloud artifacts docker tags list` for
            # artifact-registry) and set TAG. Replace the line below.
            TAG="$(resolve-latest-tag "$image")"
            # No --fail-on: findings never fail this job.
            "$RUNNER_TEMP/grype" "${image}:${TAG}" -o json --file "image-scan-report/grype-${name}.json"
          done

      - name: Upload reports
        if: always()
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: image-scan-report
          path: image-scan-report/grype-*.json
          if-no-files-found: error
```

`resolve-latest-tag` is a placeholder for the repo's own tag lookup; pin every `uses:` to a
commit SHA like the rest of the repo's workflows.

## Registry auth variants

Reuse the auth the repo's publish workflow already uses — do not introduce new credentials.
Put exactly one of these before the "Install Grype" step.

### ghcr

```yaml
      - name: Log in to GHCR
        uses: docker/login-action@8aa5831fb8d48d8f76594c7ddde61ae58019f550 # v4.8.0
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}
```

Needs `permissions: packages: read`. Grype reads the login from the Docker config.

### artifact-registry

```yaml
      - name: Authenticate to Google Cloud
        uses: google-github-actions/auth@<sha> # pin to the version the publish workflow uses
        with:
          workload_identity_provider: ${{ vars.WORKLOAD_IDENTITY_PROVIDER }}
          service_account: ${{ vars.SCAN_SERVICE_ACCOUNT }}

      - name: Configure Docker for Artifact Registry
        run: gcloud auth configure-docker REGION-docker.pkg.dev --quiet
```

Needs `permissions: id-token: write` and a service account with
`roles/artifactregistry.reader`. Copy the provider/service-account wiring from the publish
workflow where possible.
