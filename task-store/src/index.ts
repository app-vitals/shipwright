/**
 * task-store/src/index.ts
 *
 * Entry point for the Shipwright task-store package. Re-exports the generated
 * PrismaClient and its types so callers depend on @shipwright/task-store rather
 * than reaching into the generated prisma/client directory directly.
 */

export type {
  CiCheckResult,
  CoverageSnapshot,
  PatrolFinding,
  PlanDocument,
  PrFinding,
  PullRequest,
  PullRequestEvent,
  ReadinessSnapshot,
  RepoCronRun,
  ReviewerOutcome,
  ReviewFinding,
  Session,
  SystemCronDefinition,
  SystemCronTrigger,
  Task,
  TaskEvent,
  TaskToken,
  VerificationCheck,
} from "../prisma/client/client.ts";
export {
  PlanDocumentKind,
  PlanDocumentRanBy,
  PrFindingDisposition,
  PrFindingSource,
  Prisma,
  PrismaClient,
  PrOrigin,
  PrPhase,
  PrReviewState,
  PrState,
  ReviewFindingVerification,
  TaskKind,
  TaskStatus,
  VerificationCheckReasonCategory,
  VerificationCheckStatus,
} from "../prisma/client/client.ts";
export type {
  BlockedByEntry,
  TaskListResult,
  TaskWithBlockedBy,
} from "./task-service.ts";
