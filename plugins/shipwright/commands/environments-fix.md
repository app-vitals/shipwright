---
name: environments-fix
description: "Route a repo's environment readiness findings as task-store tasks (auto / review / plan), one task per check, and record the patrol run. Requires --repo org/repo and /environments-scan first. Flags: --dry-run."
argument-hint: "--repo org/repo [--dry-run]"
---

Invoke the `environments-fix` skill.

**Waivers:** a check can be waived per repo in `docs/patrols/environments-waivers.json`
(`{"waivers":[{"check":"<check-id>","reason":"<why>"}]}`); waived checks produce no finding or
task and are listed with their reason under "Waived checks" in `docs/patrols/environments.md`.
See the environments-scan skill, "Waiving a check". An invalid waiver file fails the scan.
