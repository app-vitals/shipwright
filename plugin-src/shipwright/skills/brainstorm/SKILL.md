---
name: brainstorm
description: "[DEPRECATED] Renamed to /prd. This stub forwards invocations for backward compatibility."
arguments:
  - name: folder-name
    description: Name of the planning session folder under planning/ (e.g., april-2026-workspace-switcher)
    required: true
---

> **Deprecated:** `/brainstorm` has been renamed to `/prd`. This command will be removed in a future release.
> Please update any cron prompts or scripts that reference `{% cmd shipwright:brainstorm %}` to use `{% cmd shipwright:prd %}` instead.

Forwarding to `/prd {% args %}` now.

/prd {% args %}
