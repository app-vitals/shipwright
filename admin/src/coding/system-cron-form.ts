/**
 * admin/src/coding/system-cron-form.ts
 * Pure validation for the system-crons settings page's repo-scope form.
 * Kept dependency-free so it is unit-testable.
 */

import { parseCronSchedule } from "./system-cron-schedule.ts";

// ─── Repo scope (CRS-1.3) ─────────────────────────────────────────────────────

/** Mirrors the task-store's cap on a 'selected' repos list. */
export const MAX_SCOPE_REPOS = 500;

export type RepoScope = "all" | "selected";

export interface ScopeFormInput {
  repoScope: RepoScope;
  repos: string[];
}

export type ScopeFormResult =
  | {
      ok: true;
      /** `undefined` when the form carried no scope: leave the definition as-is. */
      value: ScopeFormInput | undefined;
    }
  | { ok: false; errors: string[] };

const REPO_SLUG = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/**
 * Validate the scope control: 'all' (clears repos) or 'selected' with at least
 * one org/repo. The task-store enforces the same rules (400) as a backstop.
 */
export function validateScopeForm(raw: {
  repoScope?: unknown;
  repos?: unknown;
}): ScopeFormResult {
  if (raw.repoScope === undefined) return { ok: true, value: undefined };
  if (raw.repoScope === "all") {
    return { ok: true, value: { repoScope: "all", repos: [] } };
  }
  if (raw.repoScope !== "selected") {
    return { ok: false, errors: ["Repository scope must be all or selected."] };
  }
  const submitted = Array.isArray(raw.repos) ? raw.repos : [];
  const repos = [
    ...new Set(
      submitted
        .filter((r): r is string => typeof r === "string")
        .map((r) => r.trim())
        .filter((r) => r !== ""),
    ),
  ];
  if (repos.length === 0) {
    return {
      ok: false,
      errors: ["Select at least one repository, or choose All repositories."],
    };
  }
  const malformed = repos.filter((r) => !REPO_SLUG.test(r));
  if (malformed.length > 0) {
    return {
      ok: false,
      errors: [`Not an org/repo name: ${malformed.join(", ")}.`],
    };
  }
  if (repos.length > MAX_SCOPE_REPOS) {
    return {
      ok: false,
      errors: [`Select at most ${MAX_SCOPE_REPOS} repositories.`],
    };
  }
  return { ok: true, value: { repoScope: "selected", repos } };
}

// ─── Create / edit form ───────────────────────────────────────────────────────

/**
 * A custom cron id: a lowercase slug, because it is embedded in every task id
 * the cron files. Hand-mirrored from task-store's isValidCronId (parity is
 * enforced by task-store/src/system-cron-form-parity.unit.test.ts).
 */
export const CRON_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export interface CronFormRaw {
  id?: unknown;
  name?: unknown;
  schedule?: unknown;
  titleTemplate?: unknown;
  descriptionTemplate?: unknown;
  repoScope?: unknown;
  repos?: unknown;
}

export interface CronFormValue {
  /** Present in create mode only. */
  id?: string;
  name: string;
  schedule: string;
  titleTemplate: string;
  descriptionTemplate: string;
  repoScope: RepoScope;
  repos: string[];
}

export type CronFormResult =
  | { ok: true; value: CronFormValue }
  | { ok: false; errors: string[] };

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/**
 * Validate the create (id + fields) or edit (fields only) form. Timezone is
 * not on the form: custom crons are always UTC. Every problem is reported.
 */
export function validateCronForm(
  raw: CronFormRaw,
  opts: {
    mode: "create" | "edit";
    /** Ids of the platform's built-in crons. */
    builtInIds?: ReadonlySet<string>;
    /** Ids already present in the account (custom crons). */
    takenIds?: ReadonlySet<string>;
  },
): CronFormResult {
  const errors: string[] = [];
  const id = text(raw.id);
  if (opts.mode === "create") {
    if (!CRON_ID_RE.test(id)) {
      errors.push(
        "Id must be a lowercase slug: letters a-z, digits and hyphens, starting with a letter or digit, at most 63 characters.",
      );
    } else if (opts.builtInIds?.has(id)) {
      errors.push(`Id '${id}' belongs to a built-in cron; choose another.`);
    } else if (opts.takenIds?.has(id)) {
      errors.push(`Id '${id}' is already used in this account.`);
    }
  }
  const name = text(raw.name);
  if (name === "") errors.push("Name is required.");
  const schedule = text(raw.schedule);
  if (schedule === "") {
    errors.push("Schedule is required: a 5-field cron expression.");
  } else {
    try {
      parseCronSchedule(schedule);
    } catch (err) {
      errors.push(
        `Invalid schedule: ${err instanceof Error ? err.message : "not a cron expression"}.`,
      );
    }
  }
  const titleTemplate = text(raw.titleTemplate);
  if (titleTemplate === "") errors.push("Title template is required.");
  const descriptionTemplate = text(raw.descriptionTemplate);
  if (descriptionTemplate === "")
    errors.push("Description template is required.");
  const scope = validateScopeForm(raw);
  if (!scope.ok) errors.push(...scope.errors);
  if (errors.length > 0 || !scope.ok) return { ok: false, errors };
  const { repoScope, repos } = scope.value ?? { repoScope: "all", repos: [] };
  return {
    ok: true,
    value: {
      ...(opts.mode === "create" ? { id } : {}),
      name,
      schedule,
      titleTemplate,
      descriptionTemplate,
      repoScope,
      repos,
    },
  };
}
