# Plan: image-scan-patrol

## Pass 1 — 2026-12-01 — specs none (verbal description)

### Problem
The agent repo's release workflow runs two report-only Trivy scans per published image and
writes results to the job summary. Nothing reads them, they never block, and the Trivy install
step can still fail an image job before the push. Trivy is also deliberately excluded from
`security-scan` (supply-chain advisory GHSA-69fq-xp46-6x23), so the release workflow runs a
tool the security patrol forbids. `security-scan` only scans checkouts (`dir:.`), so OS-package
CVEs in published images are tracked nowhere.

### Design
- **Scan in a scheduled workflow, per repo, from a template.** Each repo that publishes
  container images gets its own `.github/workflows/image-scan.yml`: scheduled and
  `workflow_dispatch`, runs pinned and sha256-verified Grype against the latest published
  tag of each image, never fails on findings, and uploads one artifact (`image-scan-report`)
  holding a Grype JSON report per image. It reuses the registry auth the repo's publish
  workflows already use, so no new credentials exist and agents hold no registry credentials.
- **No shared/reusable workflow.** Copies are made from a documented template (a reference
  file in the plugin). Pin drift is accepted and detected by the patrol instead.
- **The patrol is the authority.** `security-scan` finds each repo's latest successful
  `image-scan.yml` run, downloads the artifact and records `image-cve` findings (HIGH/CRITICAL,
  fixable only) in the task store, deduped by CVE and image. It also records a posture finding
  when a repo publishes images but has no scan workflow, or when its Grype pin is stale versus
  the template.
- **Trivy is removed** from the agent repo's release workflow, its test and its doc only after
  the agent repo has its own scan workflow and the patrol reads it. The copy of that doc under
  `docs/platform/` in this repo is a generated snapshot and refreshes at the next platform
  release; it is not edited by hand.
- Artifacts and job summaries, not GitHub Code Scanning (Code Scanning on private repos needs
  GitHub Advanced Security).

### Tasks
| Task | Repo | Title | Depends on |
|---|---|---|---|
| image-scan-patrol-1.1 | shipwright | docs: add the image scan workflow template and artifact contract | — |
| image-scan-patrol-2.1 | agent | ci: add a scheduled image scan workflow | 1.1 |
| image-scan-patrol-2.2 | shipwright | ci: add a scheduled image scan workflow | 1.1 |
| image-scan-patrol-2.3 | private repo | ci: add a scheduled image scan workflow | 1.1 |
| image-scan-patrol-2.4 | private repo | ci: add a scheduled image scan workflow | 1.1 |
| image-scan-patrol-2.5 | private repo | ci: add a scheduled image scan workflow | 1.1 |
| image-scan-patrol-3.1 | shipwright | feat: scan published images in security-scan from the image-scan artifact | 1.1 |
| image-scan-patrol-4.1 | agent | ci: remove the Trivy scan from the release workflow | 2.1, 3.1 |

```
[START]
  └─ 1.1 template + artifact contract
        ├─ 2.1 agent scan workflow ─────────┐
        ├─ 2.2 shipwright scan workflow     │
        ├─ 2.3 / 2.4 / 2.5 private repos    ├─ 4.1 remove Trivy
        └─ 3.1 security-scan reads artifact ┘
```

Safe to deploy standalone: yes for every task. 4.1 removes a report-only step nothing consumes,
and its dependencies make sure the replacement exists first.

### Decision Log
- Artifact plus job summary rather than Code Scanning: avoids a paid-plan dependency on private repos.
- No `docs/platform/` task: generated snapshot, guarded by the platform-docs-guard workflow.
- 3.1 depends only on 1.1: until a repo's copy lands the patrol reports it as a missing-workflow posture finding, which is accurate.
- 2.x use the repo's existing publish auth; a task that would need a new secret or variable blocks for a human instead of adding one.
