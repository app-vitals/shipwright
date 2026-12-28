/**
 * admin/src/coding/system-cron-form.ts
 * Collects the system-crons settings page's create/edit/scope form values.
 * Dependency-free so it is unit-testable.
 *
 * This is deliberately not a validator: the task-store service
 * (task-store/src/system-cron-service.ts) is the single place that enforces
 * the cron rules (id format, built-in and taken ids, required fields,
 * schedule syntax, scope) and answers 422 with a message the page shows.
 * The only pre-checks kept here are syntactic: trim text, drop blank and
 * duplicate repo entries, default an absent scope to "all", and turn a
 * max-open-tasks entry of plain digits into a number.
 */

export type RepoScope = "all" | "selected";

export interface ScopeFormInput {
  repoScope: RepoScope;
  repos: string[];
}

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

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/**
 * The scope control as the service expects it: 'all' carries no repos;
 * anything else carries the submitted repos, trimmed and de-duplicated.
 * `undefined` when the form carried no scope: leave the definition as-is.
 */
export function collectScopeForm(raw: {
  repoScope?: unknown;
  repos?: unknown;
}): ScopeFormInput | undefined {
  if (raw.repoScope === undefined) return undefined;
  if (raw.repoScope === "all") return { repoScope: "all", repos: [] };
  const submitted = Array.isArray(raw.repos) ? raw.repos : [];
  const repos = [...new Set(submitted.map(text).filter((r) => r !== ""))];
  // Cast only for the type: any value other than "all"/"selected" is
  // passed through as submitted and refused by the service (422).
  return { repoScope: String(raw.repoScope) as RepoScope, repos };
}

/**
 * The max-open-tasks input: plain digits become a number, anything else
 * ("3.5", "1e2", "") stays as typed for the service to refuse (422).
 * `undefined` when the form carried no such field: leave the value as-is.
 */
export function collectMaxOpenTasksForm(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  const value = text(raw);
  // Cast only for the type, as for an unknown scope above.
  return /^\d+$/.test(value) ? Number(value) : (raw as number);
}

/** The create (id + fields) or edit (fields only) form, trimmed, unvalidated. */
export function collectCronForm(
  raw: CronFormRaw,
  opts: { mode: "create" | "edit" },
): CronFormValue {
  const scope = collectScopeForm(raw) ?? { repoScope: "all", repos: [] };
  return {
    ...(opts.mode === "create" ? { id: text(raw.id) } : {}),
    name: text(raw.name),
    schedule: text(raw.schedule),
    titleTemplate: text(raw.titleTemplate),
    descriptionTemplate: text(raw.descriptionTemplate),
    ...scope,
  };
}
