/**
 * task-store/src/system-cron-service.ts
 * SystemCronService — system-cron definitions plus the idempotent fire
 * operation (SCR-1.1).
 *
 * A system cron is a definition (schedule, timezone, title/description
 * templates) whose every firing fans out into one ordinary `dev` task per
 * repo. The scheduler that decides *when* to fire lives outside the task
 * store; it calls fire(cronId, { scheduledFor, repos }) and this service
 * guarantees each (cronId, scheduledFor) slot is claimed exactly once.
 *
 * fire() runs ONE interactive transaction:
 *   0. Take pg_try_advisory_xact_lock(hashtext(accountId || ':' || cronId)).
 *      A fire that cannot get it (another fire for the same account and cron
 *      is in flight) returns { claimed: false } having written nothing, so
 *      the slot stays unclaimed and the scheduler retries it next tick. The
 *      lock serializes fires per (account, cron) so the open-task check
 *      below cannot race.
 *   0b. Drop repos that already have an open scan task: a task in this
 *      account with source 'system-cron', this cron's originRef and status
 *      pending or in_progress. A blocked scan task does not hold its repo; it
 *      stays as the failure notice until a later one finishes (scan-task.ts).
 *      Tasks from downstream skills (security-fix, error-fix, ...) share
 *      originRef but have a different source and do not count.
 *   1. INSERT the SystemCronTrigger row with ON CONFLICT DO NOTHING
 *      (createMany + skipDuplicates) on the [accountId, cronId, scheduledFor] unique key.
 *      Under Postgres's default READ COMMITTED, a concurrent fire for the same
 *      slot blocks on the in-flight unique-index entry until the first
 *      transaction commits, then inserts nothing (count 0) — so exactly one
 *      caller wins. If the first transaction instead rolls back, the waiter's
 *      insert proceeds and it becomes the winner.
 *   2. Losers return { claimed: false } having written nothing.
 *   3. The winner bulk-inserts one task per kept repo (deterministic ids — see
 *      system-cron-template.ts) and dispatches a single `task.write` webhook
 *      for the batch, mirroring TaskService.bulk(). The trigger's taskCount
 *      is the number of kept repos. When every repo is skipped the slot stays
 *      claimed with taskCount 0, no task is written and no webhook is sent
 *      (claimed:true, taskIds []).
 * Any failure after step 1 rolls back the trigger row together with the
 * tasks, so a retry after failure can claim the slot afresh and never
 * produces duplicate tasks. A task-id collision rolls the claim back and
 * surfaces as a 409 (distinct repos that collide are rejected up front with a
 * 400); any other P2002 escaping the transaction is reported as a lost race,
 * i.e. claimed:false.
 *
 * Account scope (SCPA-1.3): crons are per account. list() takes an account
 * (its built-ins plus its custom crons) or null (every account holding at
 * least one stored row). Every single-cron method acts on exactly one
 * (accountId, id); there is no any-account lookup by id. Generated tasks and
 * the trigger row carry that account.
 */

import {
  assertAdminForbidden,
  isAdmin,
  type Principal,
} from "./access-policy.ts";
import { resolveReadAccount, resolveWriteAccount } from "./account-scope.ts";
import { type Clock, SystemClock } from "./clock.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  UnprocessableEntityError,
} from "./errors.ts";
import type {
  Prisma,
  PrismaClient,
  SystemCronDefinition,
  Task,
} from "./index.ts";
import { cursorWhere, decodeCursor, encodeCursor } from "./lib/cursor.ts";
import type { OriginKind } from "./origin-kinds.ts";
import { SYSTEM_CRON_TASK_SOURCE } from "./scan-task.ts";
import { assertValidCronSchedule } from "./system-cron-schedule.ts";
import {
  formatSlot,
  isValidCronId,
  isValidSystemCronRepo,
  parseScheduledFor,
  renderRepoTemplate,
  systemCronTaskBranch,
  systemCronTaskId,
} from "./system-cron-template.ts";
import { bulkTxTimeoutMs, MAX_BULK_TASKS } from "./task-service.ts";
import { assertTaskSize } from "./task-size.ts";
import type { WebhookDispatcher } from "./webhook-dispatcher.ts";

/** Max repos per fire — the same cap (and tx budget) as POST /tasks/bulk. */
export const MAX_FIRE_REPOS = MAX_BULK_TASKS;

/** The max-open-tasks value of a cron whose account never set one. */
export const DEFAULT_MAX_OPEN_TASKS = 3;
/** Largest value the Postgres int4 column holds. */
const MAX_OPEN_TASKS_CEILING = 2_147_483_647;

/**
 * The code-owned fields of a built-in system cron. They are always read from
 * DEFAULT_SYSTEM_CRONS, never from a stored row.
 */
export interface BuiltInSystemCron {
  id: string;
  name: string;
  schedule: string;
  timezone: string;
  titleTemplate: string;
  descriptionTemplate: string;
}

/**
 * The built-in system crons (SCR-1.3, per account since SCPA-1.3). Every
 * account has each of them: name, schedule, timezone and both templates come
 * from this list on every read (a stored row's copies of those columns are
 * never read), while an account stores only enabled, enabledAt, repoScope,
 * repos and maxOpenTasks for a built-in. An account with no stored row for a
 * built-in has it disabled with scope all and the default maxOpenTasks;
 * enabling, disabling or changing a setting creates the row. Nothing is seeded
 * at boot. The PATCH API accepts only repoScope/repos/maxOpenTasks for
 * these ids (422 otherwise); to customize one, create your own definition via
 * POST /system-crons.
 * Schedules match the agent-level crons they replace.
 */
export const DEFAULT_SYSTEM_CRONS: readonly BuiltInSystemCron[] = [
  {
    id: "docs-freshness",
    name: "Docs freshness",
    schedule: "0 7 * * *",
    timezone: "UTC",
    titleTemplate: "Docs freshness: {repo}",
    descriptionTemplate: "/shipwright:research-docs --auto --repo {repo}",
  },
  {
    id: "test-readiness",
    name: "Test readiness",
    schedule: "0 6 * * *",
    timezone: "UTC",
    titleTemplate: "Test readiness: {repo}",
    descriptionTemplate:
      "/shipwright:test-readiness --repo {repo} --full --publish",
  },
  {
    id: "entropy-patrol",
    name: "Entropy patrol",
    schedule: "0 4 * * 1",
    timezone: "UTC",
    titleTemplate: "Entropy patrol: {repo}",
    descriptionTemplate:
      "/shipwright:entropy-scan --repo {repo}\n/shipwright:entropy-fix --repo {repo}",
  },
  {
    id: "environments",
    name: "Environments patrol",
    schedule: "0 3 * * 1",
    timezone: "UTC",
    titleTemplate: "Environments patrol: {repo}",
    descriptionTemplate:
      "/shipwright:environments-scan --repo {repo}\n/shipwright:environments-fix --repo {repo}",
  },
  {
    id: "agent-readiness",
    name: "Agent readiness",
    schedule: "0 8 * * *",
    timezone: "UTC",
    titleTemplate: "Agent readiness: {repo}",
    descriptionTemplate: "/shipwright:agent-readiness --repo {repo}",
  },
  {
    id: "security-patrol",
    name: "Security patrol",
    schedule: "0 6 * * *",
    timezone: "UTC",
    titleTemplate: "Security patrol: {repo}",
    descriptionTemplate:
      "/shipwright:security-scan --repo {repo}\n/shipwright:security-fix --repo {repo}",
  },
  {
    id: "duplication-patrol",
    name: "Duplication patrol",
    schedule: "0 5 * * 1",
    timezone: "UTC",
    titleTemplate: "Duplication patrol: {repo}",
    descriptionTemplate:
      "/shipwright:duplication-scan --repo {repo}\n/shipwright:duplication-fix --repo {repo}",
  },
  {
    id: "error-patrol",
    name: "Error patrol",
    schedule: "0 4 * * *",
    timezone: "UTC",
    titleTemplate: "Error patrol: {repo}",
    descriptionTemplate:
      "/shipwright:error-scan --repo {repo}\n/shipwright:error-fix --repo {repo}\n/shipwright:error-resolve --repo {repo}\nThese three commands are not independent suggestions -- invoke each one immediately after the previous one finishes, in this same session, using the Skill tool. Do not stop after a command's own output tells you to 'run /X next' (e.g. error-scan's summary) -- that phrasing is written for a standalone manual invocation, not this chained session. Continue automatically through all three commands before doing anything else.",
  },
];

export interface CreateSystemCronInput {
  id: string;
  name: string;
  schedule: string;
  timezone?: string;
  enabled?: boolean;
  titleTemplate: string;
  descriptionTemplate: string;
  /** CRS-1.1: 'all' (default) or 'selected' (requires `repos`). */
  repoScope?: string;
  /** org/repo list; only meaningful (and required) when repoScope is 'selected'. */
  repos?: unknown;
  /** Positive integer (default DEFAULT_MAX_OPEN_TASKS). */
  maxOpenTasks?: unknown;
}

export type UpdateSystemCronInput = Partial<
  Omit<CreateSystemCronInput, "id" | "enabled">
>;

export const REPO_SCOPES = ["all", "selected"] as const;
export type RepoScope = (typeof REPO_SCOPES)[number];

export interface FireSystemCronInput {
  scheduledFor: unknown;
  repos: unknown;
}

export interface FireSystemCronResult {
  claimed: boolean;
  cronId: string;
  /** Normalized whole-second UTC ISO timestamp of the slot. */
  scheduledFor: string;
  /** Compact UTC slot string (YYYYMMDDTHHMMSSZ) embedded in task ids. */
  slot: string;
  /** Ids of the tasks this call created — always [] when claimed is false. */
  taskIds: string[];
}

/**
 * A system cron as one account sees it (SCPA-1.3). For a built-in the
 * code-owned fields come from DEFAULT_SYSTEM_CRONS and only enabled,
 * enabledAt, repoScope, repos and maxOpenTasks from the account's stored row;
 * createdAt and updatedAt are null while the account has no stored row for it.
 */
export type ResolvedSystemCron = Omit<
  SystemCronDefinition,
  "createdAt" | "updatedAt"
> & {
  createdAt: Date | null;
  updatedAt: Date | null;
  /** True for an id in DEFAULT_SYSTEM_CRONS. */
  builtIn: boolean;
};

/** The subset of SystemCronService the routes depend on. */
export interface SystemCronServiceLike {
  /**
   * Throws 403 unless the principal may write system crons (admin only).
   * Routes call this before request validation so a denied caller gets 403,
   * not a body-validation error.
   */
  assertCanWrite(principal: Principal): void;
  list(
    principal: Principal,
    filters: { accountId?: string | null; enabled?: boolean },
  ): Promise<ResolvedSystemCron[]>;
  create(
    principal: Principal,
    data: CreateSystemCronInput,
    accountOverride?: string,
  ): Promise<ResolvedSystemCron>;
  update(
    principal: Principal,
    id: string,
    patch: UpdateSystemCronInput,
    accountOverride?: string,
  ): Promise<ResolvedSystemCron>;
  setEnabled(
    principal: Principal,
    id: string,
    enabled: boolean,
    accountOverride?: string,
  ): Promise<ResolvedSystemCron>;
  delete(
    principal: Principal,
    id: string,
    accountOverride?: string,
  ): Promise<void>;
  fire(
    principal: Principal,
    id: string,
    input: FireSystemCronInput,
    accountOverride?: string,
  ): Promise<FireSystemCronResult>;
  lastTrigger(
    principal: Principal,
    id: string,
    accountOverride?: string,
  ): Promise<{ scheduledFor: string | null }>;
  recentTriggers(
    principal: Principal,
    id: string,
    limit: number,
    accountOverride?: string,
    cursor?: string,
  ): Promise<{ triggers: RecentTrigger[]; nextCursor?: string | null }>;
}

/** The built-in definition for `id`, or undefined for a custom id. */
export function builtInSystemCron(id: string): BuiltInSystemCron | undefined {
  return DEFAULT_SYSTEM_CRONS.find((d) => d.id === id);
}

/**
 * Combines a built-in (or undefined for a custom id) with one account's
 * stored row (or null) into the cron that account sees. Pure.
 *   - built-in: name, schedule, timezone and templates from `builtIn`
 *     always; enabled, enabledAt, repoScope, repos and maxOpenTasks from
 *     `row`, or disabled / scope all / the default when the account has no
 *     row.
 *   - custom: the stored row unchanged; null when there is no row.
 */
export function resolveSystemCron(
  accountId: string,
  builtIn: BuiltInSystemCron | undefined,
  row: SystemCronDefinition | null,
): ResolvedSystemCron | null {
  if (!builtIn) return row ? { ...row, builtIn: false } : null;
  return {
    id: builtIn.id,
    accountId,
    name: builtIn.name,
    schedule: builtIn.schedule,
    timezone: builtIn.timezone,
    titleTemplate: builtIn.titleTemplate,
    descriptionTemplate: builtIn.descriptionTemplate,
    enabled: row?.enabled ?? false,
    enabledAt: row?.enabledAt ?? null,
    repoScope: row?.repoScope ?? "all",
    repos: row?.repos ?? [],
    maxOpenTasks: row?.maxOpenTasks ?? DEFAULT_MAX_OPEN_TASKS,
    createdAt: row?.createdAt ?? null,
    updatedAt: row?.updatedAt ?? null,
    builtIn: true,
  };
}

/**
 * Every built-in plus the account's custom crons, resolved for `accountId`
 * and ordered by id. Rows of other accounts are ignored. Pure.
 */
export function resolveAccountSystemCrons(
  accountId: string,
  rows: readonly SystemCronDefinition[],
): ResolvedSystemCron[] {
  const own = new Map(
    rows.filter((r) => r.accountId === accountId).map((r) => [r.id, r]),
  );
  const resolved: ResolvedSystemCron[] = [];
  for (const builtIn of DEFAULT_SYSTEM_CRONS) {
    const cron = resolveSystemCron(
      accountId,
      builtIn,
      own.get(builtIn.id) ?? null,
    );
    if (cron) resolved.push(cron);
  }
  for (const row of own.values()) {
    if (builtInSystemCron(row.id)) continue;
    const cron = resolveSystemCron(accountId, undefined, row);
    if (cron) resolved.push(cron);
  }
  return resolved.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** One claimed slot as returned by recentTriggers. */
export interface RecentTrigger {
  scheduledFor: string;
  /** SystemCronTrigger.createdAt — when the slot was claimed. */
  claimedAt: string;
  taskCount: number;
}

/**
 * Narrow a definition to an agent token's repo scope. `agentRepos` null or
 * undefined means unrestricted (admin). A `selected` definition keeps only
 * the in-scope repos and is hidden (null) when none remain; an `all`
 * definition stays visible unchanged.
 */
export function narrowToRepoScope<
  T extends { repoScope: string; repos: string[] },
>(def: T, agentRepos: readonly string[] | null | undefined): T | null {
  if (agentRepos == null || def.repoScope === "all") return def;
  const inScope = new Set(agentRepos);
  const repos = def.repos.filter((r) => inScope.has(r));
  return repos.length === 0 ? null : { ...def, repos };
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code: string }).code === "P2002"
  );
}

const FIELD_LABELS: Record<string, string> = {
  name: "Name",
  titleTemplate: "Title template",
  descriptionTemplate: "Description template",
};

/** A required text field; 422 "<Label> is required." when absent or blank. */
function requireNonEmpty(field: string, value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new UnprocessableEntityError(
      `${FIELD_LABELS[field] ?? field} is required.`,
    );
  }
  return value;
}

/** A 5-field cron expression the scheduler can evaluate; 422 otherwise. */
function validateSchedule(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new UnprocessableEntityError(
      "Schedule is required: a 5-field cron expression.",
    );
  }
  const schedule = value.trim();
  try {
    assertValidCronSchedule(schedule);
  } catch (err) {
    throw new UnprocessableEntityError(
      `Invalid schedule: ${err instanceof Error ? err.message : "not a cron expression"}.`,
    );
  }
  return schedule;
}

/**
 * Runs every check and reports all failures in one 422 (messages joined by a
 * space, as the admin form always has), so a caller fixes them in one pass.
 * A non-422 error from a check propagates unchanged.
 */
function allValid(checks: Array<() => unknown>): void {
  const messages: string[] = [];
  for (const check of checks) {
    try {
      check();
    } catch (err) {
      if (!(err instanceof UnprocessableEntityError)) throw err;
      messages.push(err.message);
    }
  }
  if (messages.length > 0) {
    throw new UnprocessableEntityError(messages.join(" "));
  }
}

const SYSTEM_OWNED_FIELDS = [
  "name",
  "schedule",
  "timezone",
  "titleTemplate",
  "descriptionTemplate",
] as const;

/**
 * Definitions whose id is in DEFAULT_SYSTEM_CRONS are owned by the platform:
 * operators may only change repoScope/repos/maxOpenTasks (and enable/disable
 * via their own routes). Any system-owned field in a PATCH for such an id is a
 * 422 naming the field. Ids created via POST keep their editable fields.
 */
export function assertPatchAllowed(
  id: string,
  patch: Record<string, unknown>,
): void {
  if (!builtInSystemCron(id)) return;
  for (const field of SYSTEM_OWNED_FIELDS) {
    if (patch[field] !== undefined) {
      throw new UnprocessableEntityError(
        `${field} is managed by the platform for system cron '${id}' and cannot be changed; only repoScope, repos and maxOpenTasks are editable`,
      );
    }
  }
}

/**
 * Timezone is no longer a setting: system crons are scheduled in UTC. The
 * column stays (the scheduler reads the stored value), but create and update
 * accept only the literal "UTC".
 */
export function validateTimezone(value: unknown): "UTC" {
  if (value !== "UTC") {
    throw new UnprocessableEntityError(
      'timezone must be "UTC" — system crons are always scheduled in UTC',
    );
  }
  return "UTC";
}

/** A whole number from 1 to the int4 ceiling; 422 otherwise (never coerced). */
function validateMaxOpenTasks(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_OPEN_TASKS_CEILING
  ) {
    throw new UnprocessableEntityError(
      `Max open tasks must be a whole number from 1 to ${MAX_OPEN_TASKS_CEILING}.`,
    );
  }
  return value;
}

/** Validates and de-duplicates the repos list for /fire (400), first-seen order. */
function validateRepos(value: unknown, allowEmpty = false): string[] {
  if (!Array.isArray(value) || (value.length === 0 && !allowEmpty)) {
    throw new BadRequestError("repos must be a non-empty array of org/repo");
  }
  const repos = [...new Set(value)];
  if (repos.length > MAX_FIRE_REPOS) {
    throw new BadRequestError(
      `repos accepts at most ${MAX_FIRE_REPOS} entries (received ${repos.length})`,
    );
  }
  for (const repo of repos) {
    if (typeof repo !== "string" || !isValidSystemCronRepo(repo)) {
      throw new BadRequestError(
        `repo '${String(repo)}' must be in org/repo format`,
      );
    }
  }
  const collision = taskIdCollision(repos as string[]);
  if (collision) throw new BadRequestError(collision);
  return repos as string[];
}

/**
 * Task ids join owner and repo with '-' (and repos compare case-folded), so
 * distinct repos can collide on one id; reject rather than let the second row
 * be silently dropped while the slot stays claimed. Returns the message, or
 * undefined when every repo maps to its own id.
 */
function taskIdCollision(repos: string[]): string | undefined {
  const seen = new Map<string, string>();
  for (const repo of repos) {
    const key = systemCronTaskId("", "", repo).toLowerCase();
    const prior = seen.get(key);
    if (prior !== undefined) {
      return `repos '${prior}' and '${repo}' map to the same task id`;
    }
    seen.set(key, repo);
  }
  return undefined;
}

/**
 * Resolves the stored (repoScope, repos) pair from a create/update input,
 * falling back to `current` for omitted fields. 'all' always clears repos;
 * 'selected' requires a valid, non-empty, de-duplicated list. Every failure
 * is a 422 with a message the admin form shows as-is.
 */
export function resolveRepoScope(
  input: { repoScope?: unknown; repos?: unknown },
  current: { repoScope: string; repos: string[] } = {
    repoScope: "all",
    repos: [],
  },
): { repoScope: RepoScope; repos: string[] } {
  const scope =
    input.repoScope === undefined ? current.repoScope : input.repoScope;
  if (scope !== "all" && scope !== "selected") {
    throw new UnprocessableEntityError(
      "Repository scope must be all or selected.",
    );
  }
  if (scope === "all") return { repoScope: "all", repos: [] };
  const submitted = input.repos === undefined ? current.repos : input.repos;
  if (!Array.isArray(submitted) || submitted.length === 0) {
    throw new UnprocessableEntityError(
      "Select at least one repository, or choose All repositories.",
    );
  }
  const repos = [...new Set(submitted)];
  const malformed = repos.filter(
    (r) => typeof r !== "string" || !isValidSystemCronRepo(r),
  );
  if (malformed.length > 0) {
    throw new UnprocessableEntityError(
      `Not an org/repo name: ${malformed.map(String).join(", ")}.`,
    );
  }
  if (repos.length > MAX_FIRE_REPOS) {
    throw new UnprocessableEntityError(
      `Select at most ${MAX_FIRE_REPOS} repositories.`,
    );
  }
  const collision = taskIdCollision(repos as string[]);
  if (collision) throw new UnprocessableEntityError(collision);
  return { repoScope: "selected", repos: repos as string[] };
}

/** System-cron writes are admin-only: agent principals get 403. */
function assertCronAdmin(principal: Principal): void {
  assertAdminForbidden(principal, "system-cron routes are admin-only");
}

/** An agent principal's repo scope (never unrestricted); null for admin. */
function repoScopeOf(principal: Principal): string[] | null {
  return isAdmin(principal) ? null : (principal.repos ?? []);
}

export class SystemCronService implements SystemCronServiceLike {
  assertCanWrite(principal: Principal): void {
    assertCronAdmin(principal);
  }

  constructor(
    private prisma: PrismaClient,
    private clock: Clock = SystemClock(),
    // Same outbound task.write dispatcher TaskService uses; no-op by default.
    private webhookDispatcher: WebhookDispatcher = async () => {},
    // Tasks fired for this account keep the account-free id format; any other
    // account's task ids carry the account id (see systemCronTaskId).
    private bootstrapAccountId: string = DEFAULT_ACCOUNT_ID,
  ) {}

  /**
   * With an account: every built-in plus the account's custom crons. With
   * null (admin, no ?accountId=): the same for every account that holds at
   * least one stored row, ordered by id then account. The NO_ACCESS
   * sentinel ("") is not an account and sees nothing. `enabled` filters the
   * resolved state; `agentRepos` narrows to an agent token's repo scope.
   */
  async list(
    principal: Principal,
    filters: { accountId?: string | null; enabled?: boolean },
  ): Promise<ResolvedSystemCron[]> {
    const agentRepos = repoScopeOf(principal);
    // A scoped principal (agent, or an admin narrowed by ?accountId=) is
    // pinned to its account; `filters.accountId` is only an admin override.
    const scope = resolveReadAccount(principal, filters.accountId);
    if (scope === "") return [];
    const rows = await this.prisma.systemCronDefinition.findMany({
      where: scope !== null ? { accountId: scope } : {},
      orderBy: [{ id: "asc" }, { accountId: "asc" }],
    });
    const accounts =
      scope !== null
        ? [scope]
        : [...new Set(rows.map((r) => r.accountId))].sort();
    const resolved = accounts
      .flatMap((accountId) => resolveAccountSystemCrons(accountId, rows))
      .sort((a, b) =>
        a.id === b.id
          ? a.accountId < b.accountId
            ? -1
            : 1
          : a.id < b.id
            ? -1
            : 1,
      );
    return resolved.flatMap((d) => {
      if (filters.enabled !== undefined && d.enabled !== filters.enabled)
        return [];
      const narrowed = narrowToRepoScope(d, agentRepos);
      return narrowed ? [narrowed] : [];
    });
  }

  /**
   * Creates a custom cron in `accountId`. An id already stored in that
   * account, or a built-in id (every account already has each built-in), is
   * a 409; the same custom id may exist in other accounts.
   */
  async create(
    principal: Principal,
    data: CreateSystemCronInput,
    accountOverride?: string,
  ): Promise<ResolvedSystemCron> {
    assertCronAdmin(principal);
    const accountId = resolveWriteAccount(principal, accountOverride);
    const id = typeof data.id === "string" ? data.id : "";
    const idValid = isValidCronId(id);
    if (idValid && builtInSystemCron(id)) {
      throw new ConflictError(
        `Id '${id}' belongs to a built-in cron; choose another.`,
      );
    }
    const enabled = data.enabled ?? true;
    // Every rule runs, so one 422 names every problem at once.
    let scope: { repoScope: RepoScope; repos: string[] } | undefined;
    let maxOpenTasks = DEFAULT_MAX_OPEN_TASKS;
    allValid([
      () => {
        if (!idValid) {
          throw new UnprocessableEntityError(
            "Id must be a lowercase slug: letters a-z, digits and hyphens, starting with a letter or digit, at most 63 characters.",
          );
        }
      },
      () => requireNonEmpty("name", data.name),
      () => validateSchedule(data.schedule),
      () => requireNonEmpty("titleTemplate", data.titleTemplate),
      () => requireNonEmpty("descriptionTemplate", data.descriptionTemplate),
      () => {
        if (data.timezone !== undefined) validateTimezone(data.timezone);
      },
      () => {
        scope = resolveRepoScope(data);
      },
      () => {
        if (data.maxOpenTasks !== undefined)
          maxOpenTasks = validateMaxOpenTasks(data.maxOpenTasks);
      },
    ]);
    if (!scope) throw new Error("unreachable: scope resolved by allValid");
    try {
      const row = await this.prisma.systemCronDefinition.create({
        data: {
          id,
          accountId,
          name: data.name as string,
          schedule: validateSchedule(data.schedule),
          timezone: "UTC",
          enabled,
          enabledAt: enabled ? this.clock.now() : null,
          titleTemplate: data.titleTemplate as string,
          descriptionTemplate: data.descriptionTemplate as string,
          repoScope: scope.repoScope,
          repos: scope.repos,
          maxOpenTasks,
        },
      });
      return { ...row, builtIn: false };
    } catch (err: unknown) {
      if (isUniqueViolation(err)) {
        throw new ConflictError(`Id '${id}' is already used in this account.`);
      }
      throw err;
    }
  }

  async update(
    principal: Principal,
    id: string,
    patch: UpdateSystemCronInput,
    accountOverride?: string,
  ): Promise<ResolvedSystemCron> {
    assertCronAdmin(principal);
    const accountId = resolveWriteAccount(principal, accountOverride);
    assertPatchAllowed(id, patch);
    const existing = await this.findScoped(id, accountId);
    const data: Prisma.SystemCronDefinitionUpdateInput = {};
    allValid([
      () => {
        if (patch.repoScope !== undefined || patch.repos !== undefined) {
          const scope = resolveRepoScope(patch, existing);
          data.repoScope = scope.repoScope;
          data.repos = scope.repos;
        }
      },
      () => {
        if (patch.maxOpenTasks !== undefined)
          data.maxOpenTasks = validateMaxOpenTasks(patch.maxOpenTasks);
      },
      () => {
        if (patch.name !== undefined)
          data.name = requireNonEmpty("name", patch.name);
      },
      () => {
        if (patch.schedule !== undefined)
          data.schedule = validateSchedule(patch.schedule);
      },
      () => {
        if (patch.timezone !== undefined)
          data.timezone = validateTimezone(patch.timezone);
      },
      () => {
        if (patch.titleTemplate !== undefined)
          data.titleTemplate = requireNonEmpty(
            "titleTemplate",
            patch.titleTemplate,
          );
      },
      () => {
        if (patch.descriptionTemplate !== undefined)
          data.descriptionTemplate = requireNonEmpty(
            "descriptionTemplate",
            patch.descriptionTemplate,
          );
      },
    ]);
    if (Object.keys(data).length === 0) return existing;
    if (existing.builtIn) await this.ensureBuiltInRow(accountId, id);
    const row = await this.prisma.systemCronDefinition.update({
      where: { accountId_id: { accountId, id } },
      data,
    });
    return this.resolveRow(accountId, row);
  }

  async setEnabled(
    principal: Principal,
    id: string,
    enabled: boolean,
    accountOverride?: string,
  ): Promise<ResolvedSystemCron> {
    assertCronAdmin(principal);
    const accountId = resolveWriteAccount(principal, accountOverride);
    let def = await this.findScoped(id, accountId);
    // A built-in with no stored row gets one (disabled, scope all) so the
    // account's choice is recorded either way.
    if (def.builtIn && def.createdAt === null) {
      await this.ensureBuiltInRow(accountId, id);
      def = await this.findScoped(id, accountId);
    }
    // Only a disabled→enabled flip moves enabledAt: re-enabling an enabled
    // definition must not push the scheduler's catch-up baseline forward.
    if (def.enabled === enabled) return def;
    const row = await this.prisma.systemCronDefinition.update({
      where: { accountId_id: { accountId, id } },
      data: { enabled, enabledAt: enabled ? this.clock.now() : null },
    });
    return this.resolveRow(accountId, row);
  }

  /**
   * Removes a custom cron and its trigger rows in one transaction. Tasks the
   * cron filed are left untouched (they carry the id only as `originRef`, no
   * foreign key). A built-in is platform-owned and cannot be deleted (409);
   * an unknown id is 404.
   */
  async delete(
    principal: Principal,
    id: string,
    accountOverride?: string,
  ): Promise<void> {
    assertCronAdmin(principal);
    const accountId = resolveWriteAccount(principal, accountOverride);
    if (builtInSystemCron(id)) {
      throw new ConflictError(
        `system cron '${id}' is a built-in and cannot be deleted; disable it instead`,
      );
    }
    await this.findScoped(id, accountId);
    await this.prisma.$transaction(async (tx) => {
      await tx.systemCronTrigger.deleteMany({
        where: { accountId, cronId: id },
      });
      await tx.systemCronDefinition.delete({
        where: { accountId_id: { accountId, id } },
      });
    });
  }

  async fire(
    principal: Principal,
    id: string,
    input: FireSystemCronInput,
    accountOverride?: string,
  ): Promise<FireSystemCronResult> {
    assertCronAdmin(principal);
    const accountId = resolveWriteAccount(principal, accountOverride);
    const scheduledFor = parseScheduledFor(input.scheduledFor);
    if (scheduledFor === null) {
      throw new BadRequestError(
        "scheduledFor must be an ISO-8601 timestamp with an explicit timezone (e.g. 2026-11-14T09:00:00Z)",
      );
    }
    // Empty is allowed: it claims the slot with no tasks (SCPA-2.2).
    const repos = validateRepos(input.repos, true);

    const def = await this.findScoped(id, accountId);
    if (!def.enabled) {
      throw new ConflictError(`system cron '${id}' is disabled`);
    }

    const slot = formatSlot(scheduledFor);
    const base = {
      cronId: def.id,
      scheduledFor: scheduledFor.toISOString(),
      slot,
    };
    const notClaimed: FireSystemCronResult = {
      claimed: false,
      ...base,
      taskIds: [],
    };

    const allTasks: Prisma.TaskCreateManyInput[] = repos.map((repo) => {
      const id = systemCronTaskId(
        def.id,
        slot,
        repo,
        def.accountId === this.bootstrapAccountId ? undefined : def.accountId,
      );
      return {
        id,
        branch: systemCronTaskBranch(id),
        accountId: def.accountId,
        title: renderRepoTemplate(def.titleTemplate, repo),
        description: renderRepoTemplate(def.descriptionTemplate, repo),
        status: "pending",
        kind: "command",
        hitl: false,
        assignee: null,
        repo,
        source: SYSTEM_CRON_TASK_SOURCE,
        // PLU-2.5: typed provenance. No owner is stamped: the owner of a task
        // is its session's (ACM-8.6).
        originKind: "cron" satisfies OriginKind,
        originRef: def.id,
      };
    });

    try {
      return await this.prisma.$transaction(
        async (tx) => {
          const [{ locked }] = await tx.$queryRaw<
            { locked: boolean }[]
          >`SELECT pg_try_advisory_xact_lock(hashtext(${def.accountId}::text || ':' || ${def.id}::text)) AS locked`;
          if (!locked) return notClaimed;

          const open = await tx.task.findMany({
            where: {
              accountId: def.accountId,
              source: SYSTEM_CRON_TASK_SOURCE,
              originRef: def.id,
              status: { in: ["pending", "in_progress"] },
              repo: { in: repos },
            },
            select: { repo: true },
          });
          const openRepos = new Set(open.map((t) => t.repo));
          const tasks = allTasks.filter(
            (t) => !openRepos.has(t.repo as string),
          );

          // Before the claim: an oversized template writes nothing.
          for (const t of tasks) assertTaskSize(t);

          const claim = await tx.systemCronTrigger.createMany({
            data: [
              {
                accountId: def.accountId,
                cronId: def.id,
                scheduledFor,
                slot,
                taskCount: tasks.length,
                createdAt: this.clock.now(),
              },
            ],
            skipDuplicates: true,
          });
          if (claim.count === 0) return notClaimed;
          if (tasks.length === 0) {
            return { claimed: true, ...base, taskIds: [] };
          }

          // No skipDuplicates: an id collision (e.g. a row created
          // out-of-band) must fail loudly and roll the claim back, matching
          // TaskService.bulk(), instead of silently dropping a repo's task.
          let rows: Task[];
          try {
            rows = await tx.task.createManyAndReturn({ data: tasks });
          } catch (err: unknown) {
            if (isUniqueViolation(err)) {
              throw new ConflictError(
                "a task with a deterministic system-cron id already exists",
              );
            }
            throw err;
          }
          await this.webhookDispatcher("task.write", rows);
          return { claimed: true, ...base, taskIds: rows.map((r) => r.id) };
        },
        { timeout: bulkTxTimeoutMs(allTasks.length) },
      );
    } catch (err: unknown) {
      if (isUniqueViolation(err)) return notClaimed;
      throw err;
    }
  }

  /** Most recent claimed slot for the definition, or null if it never fired. */
  async lastTrigger(
    principal: Principal,
    id: string,
    accountOverride?: string,
  ): Promise<{ scheduledFor: string | null }> {
    const accountId = resolveWriteAccount(principal, accountOverride);
    await this.findScoped(id, accountId, repoScopeOf(principal));
    const latest = await this.prisma.systemCronTrigger.aggregate({
      where: { accountId, cronId: id },
      _max: { scheduledFor: true },
    });
    return { scheduledFor: latest._max.scheduledFor?.toISOString() ?? null };
  }

  /**
   * The definition's most recent claimed slots, newest first by scheduledFor
   * (createdAt breaks ties), capped at `limit`.
   */
  async recentTriggers(
    principal: Principal,
    id: string,
    limit: number,
    accountOverride?: string,
    cursor?: string,
  ): Promise<{ triggers: RecentTrigger[]; nextCursor?: string | null }> {
    const accountId = resolveWriteAccount(principal, accountOverride);
    await this.findScoped(id, accountId, repoScopeOf(principal));
    // (accountId, cronId, scheduledFor) is unique, so (scheduledFor, id) is a
    // total order consistent with the newest-first listing. The cursor
    // encodes scheduledFor in the createdAt slot of the shared codec.
    const own = { accountId, cronId: id };
    const where =
      cursor !== undefined
        ? {
            AND: [
              own,
              cursorWhere(decodeCursor(cursor), "desc", "scheduledFor"),
            ],
          }
        : own;
    // Fetch limit+1 rows to learn whether another page exists.
    const fetched = await this.prisma.systemCronTrigger.findMany({
      where,
      orderBy: [{ scheduledFor: "desc" }, { id: "desc" }],
      take: limit + 1,
    });
    const hasMore = fetched.length > limit;
    const rows = hasMore ? fetched.slice(0, limit) : fetched;
    const last = rows[rows.length - 1];
    return {
      triggers: rows.map((r) => ({
        scheduledFor: r.scheduledFor.toISOString(),
        claimedAt: r.createdAt.toISOString(),
        taskCount: r.taskCount,
      })),
      nextCursor:
        hasMore && last
          ? encodeCursor({ createdAt: last.scheduledFor, id: last.id })
          : null,
    };
  }

  /** Resolves a stored row for its account. */
  private resolveRow(
    accountId: string,
    row: SystemCronDefinition,
  ): ResolvedSystemCron {
    return resolveSystemCron(
      accountId,
      builtInSystemCron(row.id),
      row,
    ) as ResolvedSystemCron;
  }

  /**
   * Inserts the account's stored row for a built-in (disabled, scope all)
   * unless it already exists. The code-owned columns get the current code
   * values only because they are required; they are never read back.
   * Race-safe: ON CONFLICT DO NOTHING.
   */
  private async ensureBuiltInRow(accountId: string, id: string): Promise<void> {
    const builtIn = builtInSystemCron(id);
    if (!builtIn) return;
    await this.prisma.systemCronDefinition.createMany({
      data: [
        {
          id,
          accountId,
          name: builtIn.name,
          schedule: builtIn.schedule,
          timezone: builtIn.timezone,
          titleTemplate: builtIn.titleTemplate,
          descriptionTemplate: builtIn.descriptionTemplate,
          enabled: false,
          enabledAt: null,
          repoScope: "all",
          repos: [],
          maxOpenTasks: DEFAULT_MAX_OPEN_TASKS,
        },
      ],
      skipDuplicates: true,
    });
  }

  /**
   * The cron `id` as account `accountId` sees it (404 when it is neither a
   * built-in nor one of the account's custom crons, or when `agentRepos`
   * leaves it no in-scope repo). Never looks at another account.
   */
  private async findScoped(
    id: string,
    accountId: string,
    agentRepos?: readonly string[] | null,
  ): Promise<ResolvedSystemCron> {
    const row =
      accountId === ""
        ? null
        : await this.prisma.systemCronDefinition.findUnique({
            where: { accountId_id: { accountId, id } },
          });
    const resolved =
      accountId === ""
        ? null
        : resolveSystemCron(accountId, builtInSystemCron(id), row);
    const def = resolved && narrowToRepoScope(resolved, agentRepos);
    if (!def) throw new NotFoundError(`system cron '${id}' not found`);
    return def;
  }
}
