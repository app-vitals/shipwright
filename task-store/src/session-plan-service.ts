/**
 * task-store/src/session-plan-service.ts
 * SessionPlanService — POST /sessions/{slug}/plan (PWE-3.1).
 *
 * One call for what plan-session used to do in three (register the plan
 * document, POST /tasks/bulk, then mark each spec planned), all inside ONE
 * transaction:
 *
 *   1. ensure the [accountId, slug] Session row;
 *   2. respect the planning lock — a live lock held by another holder is a
 *      409 (same body as POST /sessions/{slug}/lock). The check is a
 *      conditional UPDATE, so it row-locks the session for the rest of the
 *      transaction and a concurrent acquire waits for this write to finish;
 *   3. for agent tokens, every repo the session already spans (task repos,
 *      document home and target repos) must be in scope;
 *   4. register the plan document (number 1, idempotent) — this also sets
 *      the session's owner (first one wins) and homeRepo (when empty), the
 *      same way POST /documents does;
 *   5. check the listed specs: each must be registered and referenced by a
 *      task (specNumber / specDocumentId), else a 400 — "planned" is derived
 *      from that reference, nothing is stamped on the spec. With exactly one
 *      listed spec, a task naming neither defaults to it;
 *      `closes` closes/links an initiative/idea/prd task (task-close-out.ts);
 *   6. create the tasks stamped with planDocumentId, originKind=document and
 *      originRef=<plan document id> via TaskService.bulk() on the same
 *      transaction client. This runs last, so the single task.write webhook
 *      fires only after every other write has landed.
 *
 *   7. when the caller passed `holder`, release the planning lock — last, so
 *      a failure keeps it.
 *
 * Any throw — a task id collision (409), an unknown spec (400), a scope
 * failure (403) or a webhook delivery failure (502) — rolls back everything,
 * including the session row and the plan document.
 *
 * The repos named by the request itself (plan repo, plan.repos, task repos)
 * are scope-checked before the transaction opens. The account is resolved
 * here too (resolveCreateAccount): a scoped principal's own, else the admin
 * `?accountId=` override, else the one account every repo involved resolves
 * to. Task payload validation (status, repo format, field types) is the
 * route's job, shared with POST /tasks/bulk.
 */

import {
  assertCanCreate,
  type Principal,
  principalActor,
  reposOutsideScope,
} from "./access-policy.ts";
import type { AccountLookup } from "./account-lookup.ts";
import { resolveCreateAccount } from "./account-scope.ts";
import type { Clock } from "./clock.ts";
import { SystemClock } from "./clock.ts";
import type { DocumentServiceLike } from "./document-service.ts";
import { BadRequestError, ConflictError, ForbiddenError } from "./errors.ts";
import type { PlanDocumentRanBy, Prisma, PrismaClient } from "./index.ts";
import type { SessionPrincipal } from "./owner-sync.ts";
import type { OwnerType } from "./owner-types.ts";
import {
  isBlankSession,
  planningLockFreeTo,
  planningLockHeldError,
} from "./session-service.ts";
import {
  invalidSessionSlugMessage,
  isValidSessionSlug,
  sessionSlugCaseConflictMessage,
} from "./session-slug.ts";
import { closeOutTask } from "./task-close-out.ts";
import {
  type BulkTxClient,
  bulkTxTimeoutMs,
  MAX_BULK_TASKS,
  type TaskServiceLike,
} from "./task-service.ts";

export interface SessionPlanDocumentInput {
  /** The session's home repo (org/repo) the plan file lives in. */
  repo: string;
  path: string;
  /** Not stored on the document: seeds the session's owner when it has none. */
  owner?: string | null;
  /** ACM-3.1: principal behind `owner`. */
  ownerId?: string | null;
  ownerType?: OwnerType | null;
  /** Target repos. */
  repos?: string[];
  /** quality-recording 4.1: the stamp of the run writing the plan (first wins). */
  pluginVersion?: string | null;
  model?: string | null;
  ranBy?: PlanDocumentRanBy | null;
}

export interface SessionPlanInput {
  session: string;
  /**
   * Pre-resolved account for internal callers; the route leaves it unset and
   * the service resolves it from the principal, override and lookup.
   */
  accountId?: string;
  /** Planning-lock identity; a live lock held by anyone else is a 409. */
  holder: string;
  plan: SessionPlanDocumentInput;
  /** Already validated (see routes/tasks.ts); stamped with the account here. */
  tasks: Prisma.TaskCreateInput[];
  /** Spec numbers to mark planned; each must be referenced by a task. */
  specs: number[];
  /** Release the planning lock on success (the caller passed `holder`). */
  releaseLock?: boolean;
  /**
   * Close (or link) an initiative/idea/prd task with this plan. Shape is
   * validated here: anything but `{ taskId: string }` is a 400.
   */
  closes?: unknown;
}

/** Data a caller passes for account resolution. */
export interface SessionPlanOptions {
  /** Admin's explicit `?accountId=` override; ignored for scoped principals. */
  accountId?: string;
  /** Resolves an unscoped plan's account by repo when no override is given. */
  accountLookup?: AccountLookup;
}

export interface SessionPlanResult {
  planDocumentId: string;
  inserted: number;
}

export interface SessionPlanServiceLike {
  /**
   * `principal` is required: the service enforces its repo scope (403) and
   * masks task-id collisions for account-scoped callers, and hands the same
   * principal to TaskService.bulk so scope is enforced there too. Internal
   * callers pass SYSTEM_PRINCIPAL explicitly.
   */
  plan(
    input: SessionPlanInput,
    principal: Principal,
    options?: SessionPlanOptions,
  ): Promise<SessionPlanResult>;
}

/**
 * The planning-lock identity for a plan write: an explicit body `holder`
 * (which also asks for the lock release on success), else the caller's actor.
 */
export function derivePlanHolder(
  explicitHolder: unknown,
  principal: Principal,
): { holder: string; releaseLock: boolean } {
  return typeof explicitHolder === "string"
    ? { holder: explicitHolder, releaseLock: true }
    : { holder: principalActor(principal), releaseLock: false };
}

/** Every task that names a session must name this one. */
export function assertTasksMatchSession(
  slug: string,
  tasks: { id?: unknown; session?: unknown }[],
): void {
  for (const task of tasks) {
    if (
      task.session !== undefined &&
      task.session !== null &&
      task.session !== slug
    ) {
      throw new BadRequestError(
        `task '${String(task.id)}' has session '${String(task.session)}', not '${slug}'`,
      );
    }
  }
}

/** `closes` must be absent/null or `{ taskId: string }`. */
export function parseCloses(closes: unknown): { taskId: string } | null {
  if (closes === undefined || closes === null) return null;
  if (
    typeof closes !== "object" ||
    typeof (closes as { taskId?: unknown }).taskId !== "string"
  ) {
    throw new BadRequestError("closes must be { taskId: string }");
  }
  return { taskId: (closes as { taskId: string }).taskId };
}

/** The repos the request itself names: plan home + targets + every task repo. */
export function requestRepos(
  plan: SessionPlanDocumentInput,
  tasks: { repo?: unknown }[],
): string[] {
  const repos = new Set<string>([plan.repo, ...(plan.repos ?? [])]);
  for (const t of tasks) {
    if (typeof t.repo === "string") repos.add(t.repo);
  }
  return [...repos];
}

type ResolvedPlanInput = SessionPlanInput & { accountId: string };

export class SessionPlanService implements SessionPlanServiceLike {
  constructor(
    private prisma: PrismaClient,
    private taskService: Pick<TaskServiceLike, "bulk">,
    private documentService: Pick<DocumentServiceLike, "register"> & {
      /** ACM-8.1: owner principal lookup, run before the transaction. */
      resolveSessionPrincipal?: (
        input: Pick<SessionPlanDocumentInput, "owner" | "ownerId">,
      ) => Promise<SessionPrincipal | null>;
    },
    private clock: Clock = SystemClock(),
  ) {}

  async plan(
    rawInput: SessionPlanInput,
    principal: Principal,
    options: SessionPlanOptions = {},
  ): Promise<SessionPlanResult> {
    assertTasksMatchSession(rawInput.session, rawInput.tasks);
    const closes = parseCloses(rawInput.closes);
    // multi-account-3.2: an admin plan without an override goes to the one
    // account every repo involved resolves to (422 naming them when several,
    // 503 on a failed lookup).
    const accountId =
      rawInput.accountId ??
      (await resolveCreateAccount(
        principal.accountId,
        options.accountId,
        requestRepos(rawInput.plan, rawInput.tasks),
        options.accountLookup,
      ));
    // Every task lands in the account the plan resolved to.
    const input: ResolvedPlanInput = {
      ...rawInput,
      accountId,
      closes,
      tasks: rawInput.tasks.map((t) => ({ ...t, accountId })),
    };
    try {
      return await this.planScoped(input, principal);
    } catch (err) {
      // Same no-leak rule as POST /tasks/bulk for a task id collision (task
      // ids are global): account-scoped callers get one fixed body. The lock
      // 409 carries its details and passes through.
      if (
        err instanceof ConflictError &&
        err.details === undefined &&
        principal.accountId !== null
      ) {
        throw new ConflictError("task id unavailable");
      }
      throw err;
    }
  }

  private async planScoped(
    input: ResolvedPlanInput,
    principal: Principal,
  ): Promise<SessionPlanResult> {
    // A no-access agent cannot create (the route used to refuse it up front).
    assertCanCreate(principal);
    const scope = { repos: principal.repos };
    const slug = input.session;
    if (isBlankSession(slug)) throw new BadRequestError("session is required");
    if (input.tasks.length > MAX_BULK_TASKS) {
      throw new BadRequestError(
        `a plan accepts at most ${MAX_BULK_TASKS} tasks per call (received ${input.tasks.length}) — split the batch`,
      );
    }
    const outside = reposOutsideScope(
      principal,
      requestRepos(input.plan, input.tasks),
    );
    if (outside.length > 0) {
      throw new ForbiddenError(
        `repos outside this token's scope: ${outside.join(", ")}`,
      );
    }
    const specs = [...new Set(input.specs)];
    const { accountId } = input;

    // ACM-8.1: resolve the owner principal before the transaction opens.
    const sessionPrincipal =
      await this.documentService.resolveSessionPrincipal?.(input.plan);

    // Block episodes for the created tasks: run only once the plan committed.
    const afterCommit: (() => Promise<void>)[] = [];
    const result = await this.prisma.$transaction(
      async (tx) => {
        const now = this.clock.now();

        // 0. Slug rules for a NEW session (STI-1.2). An existing session with
        // this exact slug is grandfathered; one differing only by case is a
        // 409 naming it; otherwise the slug must match the format.
        const existing = await tx.session.findFirst({
          where: { accountId, slug: { equals: slug, mode: "insensitive" } },
          select: { slug: true },
        });
        if (existing && existing.slug !== slug) {
          throw new ConflictError(
            sessionSlugCaseConflictMessage(slug, existing.slug),
            { existingSlug: existing.slug },
          );
        }
        if (!existing && !isValidSessionSlug(slug)) {
          throw new BadRequestError(invalidSessionSlugMessage(slug));
        }

        // 1. Session row (race-safe ON CONFLICT DO NOTHING, as in
        // SessionService.upsert / DocumentService.register).
        await tx.session.createMany({
          data: [{ slug, accountId }],
          skipDuplicates: true,
        });

        // 2. Planning lock. The conditional UPDATE both checks the lock and
        // row-locks the session until this transaction ends.
        const { count } = await tx.session.updateMany({
          where: { accountId, slug, ...planningLockFreeTo(input.holder, now) },
          data: { updatedAt: now },
        });
        if (count === 0) {
          const row = await tx.session.findUniqueOrThrow({
            where: { accountId_slug: { accountId, slug } },
          });
          throw planningLockHeldError(row);
        }

        // 3. The session's existing repos must be in an agent's scope too.
        if (scope.repos !== null) {
          await this.assertSessionInScope(tx, slug, accountId, scope.repos);
        }

        // 4. Plan document (idempotent on [accountId, session, plan, 1]).
        const doc = await this.documentService.register(
          {
            session: slug,
            kind: "plan",
            repo: input.plan.repo,
            path: input.plan.path,
            owner: input.plan.owner,
            ownerId: input.plan.ownerId,
            ownerType: input.plan.ownerType,
            repos: input.plan.repos,
            pluginVersion: input.plan.pluginVersion,
            model: input.plan.model,
            ranBy: input.plan.ranBy,
          },
          accountId,
          { ...principal, accountId },
          tx,
          sessionPrincipal ?? null,
        );

        // 5. Specs planned (derived). Every listed spec must be referenced by a task
        // (specDocumentId, or specNumber resolved to the spec's id).
        const specIds = new Map<number, string>();
        for (const number of specs) {
          const spec = await tx.planDocument.findUnique({
            where: {
              accountId_session_kind_number: {
                accountId,
                session: slug,
                kind: "spec",
                number,
              },
            },
            select: { id: true },
          });
          if (!spec) {
            throw new BadRequestError(
              `spec ${number} is not registered in session '${slug}'`,
            );
          }
          specIds.set(number, spec.id);
        }
        const referenced = new Set<string>();
        const taskRows = input.tasks.map((t) => {
          const { specNumber, ...rest } = t as Record<string, unknown>;
          if (specNumber !== undefined && specNumber !== null) {
            if (!Number.isInteger(specNumber)) {
              throw new BadRequestError("'specNumber' must be an integer");
            }
            const id = specIds.get(specNumber as number);
            if (id === undefined) {
              throw new BadRequestError(
                `task '${String(t.id)}' has specNumber ${String(specNumber)}, which is not in specs`,
              );
            }
            if (rest.specDocumentId == null) rest.specDocumentId = id;
          }
          // One-spec plan: a task naming neither a spec number nor a spec
          // document id defaults to that spec. Several specs: only explicit.
          if (
            specIds.size === 1 &&
            (specNumber === undefined || specNumber === null) &&
            rest.specDocumentId == null
          ) {
            rest.specDocumentId = [...specIds.values()][0];
          }
          if (typeof rest.specDocumentId === "string") {
            referenced.add(rest.specDocumentId);
          }
          return rest;
        });
        const unreferenced = specs.filter(
          (n) => !referenced.has(specIds.get(n) as string),
        );
        if (unreferenced.length > 0) {
          throw new BadRequestError(
            `spec ${unreferenced.join(", ")} is listed in specs but no task references it (set specNumber or specDocumentId on a task)`,
          );
        }
        // 5b. Close (or link) the initiative/prd task this plan answers.
        // A missing or non-closable task is left alone, never an error.
        const closes = input.closes as { taskId: string } | null;
        if (closes?.taskId) {
          await closeOutTask(tx, {
            accountId,
            taskId: closes.taskId,
            link: "planDocumentId",
            documentId: doc.id,
            documentPath: input.plan.path,
            scopeRepos: scope.repos,
            now,
          });
        }

        // 6. Tasks, stamped with the plan document, last. A task carries no
        // owner of its own (ACM-8.6): its owner is the session's.
        let inserted = 0;
        if (taskRows.length > 0) {
          const stamped = taskRows.map((t) => ({
            ...t,
            session: slug,
            planDocumentId: doc.id,
            originKind: "document",
            originRef: doc.id,
          })) as Prisma.TaskCreateInput[];
          ({ inserted } = await this.taskService.bulk(
            principal,
            stamped,
            tx as BulkTxClient,
            {
              accountOverride: accountId,
              deferAfterCommit: (run) => afterCommit.push(run),
            },
          ));
        }

        // 7. Release the planning lock last, so any failure above rolls the
        // release back and the lock stays held. No-op when free or expired.
        if (input.releaseLock) {
          await tx.session.updateMany({
            where: { accountId, slug, planningLockHolder: input.holder },
            data: { planningLockHolder: null, planningLockExpiresAt: null },
          });
        }
        return { planDocumentId: doc.id, inserted };
      },
      { timeout: bulkTxTimeoutMs(input.tasks.length) },
    );
    for (const run of afterCommit) await run();
    return result;
  }

  /**
   * Same all-repos rule as PATCH /sessions/{slug} (PWE-1.1), applied to what
   * the session already holds. Names no repo: the caller may not be able to
   * see the session.
   */
  private async assertSessionInScope(
    tx: Prisma.TransactionClient,
    slug: string,
    accountId: string,
    scope: string[],
  ): Promise<void> {
    // Sequential: an interactive transaction runs on one connection.
    const tasks = await tx.task.findMany({
      where: { accountId, session: slug, repo: { not: null } },
      select: { repo: true },
      distinct: ["repo"],
    });
    const docs = await tx.planDocument.findMany({
      where: { accountId, session: slug },
      select: { repo: true, repos: true },
    });
    const repos = new Set<string>();
    for (const t of tasks) if (t.repo) repos.add(t.repo);
    for (const d of docs) {
      repos.add(d.repo);
      for (const r of d.repos) repos.add(r);
    }
    if ([...repos].some((r) => !scope.includes(r))) {
      throw new ForbiddenError(
        "session spans repos outside this token's scope",
      );
    }
  }
}
