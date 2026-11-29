/**
 * Derive a session slug for cron-origin tasks so patrol/cron-filed work
 * groups under "{originRef}-{repo-slug}" (e.g. "error-patrol-shipwright")
 * without the cron skills having to set `session` themselves.
 */

import { isValidSessionSlug } from "./session-slug.ts";

export interface CronSessionInput {
  originKind?: string | null;
  originRef?: string | null;
  repo?: string | null;
  session?: string | null;
}

/**
 * Returns the derived slug, or null when no session should be derived: the
 * task is not cron-origin, originRef/repo is blank, an explicit non-blank
 * session is already set, or the result is not a valid slug (warns — a bad
 * originRef must never fail the write).
 */
export function deriveCronSession(task: CronSessionInput): string | null {
  if (task.originKind !== "cron") return null;
  if (task.session?.trim()) return null;
  const originRef = task.originRef?.trim();
  const repo = task.repo?.trim();
  if (!originRef || !repo) return null;
  const repoSlug = repo.split("/").filter(Boolean).pop();
  if (!repoSlug) return null;
  const slug = `${originRef}-${repoSlug}`.toLowerCase();
  if (!isValidSessionSlug(slug)) {
    console.warn(
      `[task-store] cannot derive cron session from originRef '${originRef}' + repo '${repo}': '${slug}' is not a valid session slug — task created without a session`,
    );
    return null;
  }
  return slug;
}
