/**
 * metrics/src/providers/task-store-recorded.ts
 * Recorded test doubles for the TaskStoreProvider's two upstream clients.
 *
 * CallCountingTaskStoreClient decorates any task-store client with a per-call
 * log so tests can assert how many upstream reads a provider issued.
 *
 * RecordedTaskStoreClient + RecordedAdminMetricsClient replay cassette data
 * deterministically (mirrors createFixturePostHogClient). They make no network
 * calls. The task-store double applies the same from/to window filtering a real
 * server would, so date-range tests exercise real filtering logic over the
 * cassette rows.
 */

import {
  type AdherenceSummary,
  type AdminMetricsClient,
  AdminMetricsClientError,
  type CronRunTokenStats,
} from "../lib/admin-metrics-client.ts";
import { qualityPrAnchor } from "../lib/perfect-pr.ts";
import {
  type AccountScope,
  type AdvisorySiblingFindingRecord,
  type BlockEpisodeQuery,
  type BlockEpisodeRecord,
  type BlockSummaryRecord,
  type CoverageSnapshotRecord,
  type CronTaskQuery,
  type EditedAfterPlanningQuery,
  type EditedAfterPlanningRecord,
  EXPORT_PR_FIELDS,
  EXPORT_TASK_FIELDS,
  type ExportPrRecord,
  type ExportTaskRecord,
  type FetchLike,
  inWindow,
  matchesRepo,
  PLAN_TASK_FIELDS,
  type PlanDocumentRecord,
  type PlanTaskRecord,
  PR_RECORD_FIELDS,
  type PrRecord,
  prAnchor,
  projectRows,
  QUALITY_PR_FIELDS,
  type QualityPrRecord,
  type ReadinessCatalogueRecord,
  type ReadinessSummaryRecord,
  type ReviewFindingRecord,
  type ReviewPassSummaryQuery,
  type ReviewPassSummaryRecord,
  type ReviewPassVersionRecord,
  type SiblingUsageQuery,
  type SiblingUsageRecord,
  type SpecDocumentRecord,
  STAGE_PR_FIELDS,
  STAGE_TASK_FIELDS,
  type StagePrRecord,
  type StageTaskRecord,
  type SystemCronRecord,
  TASK_RECORD_FIELDS,
  type TaskRecord,
  type TaskStoreClient,
  TaskStoreClientError,
  taskAnchor,
  VERDICT_PR_FIELDS,
  type VerdictPrRecord,
  type VerificationCheckSummaryQuery,
  type VerificationCheckSummaryRecord,
  type WaitingSessionRecord,
} from "../lib/task-store-client.ts";

const EMPTY_CATALOGUE: ReadinessCatalogueRecord = {
  version: 2,
  levels: [],
  checks: [],
  systemCrons: [],
  owners: [],
};

const EMPTY_READINESS: ReadinessSummaryRecord = {
  changeWindowDays: 30,
  percentAtOrAboveFloor: null,
  repoCount: 0,
  staleCount: 0,
  rescorePendingCount: 0,
  levelDistribution: { "0": 0, "1": 0, "2": 0, "3": 0, "4": 0, "5": 0 },
  repos: [],
  trend: [],
};

/** Canned block-episode data (rows may carry accountId). */
export interface RecordedBlocks {
  summary?: BlockSummaryRecord;
  episodes?: BlockEpisodeRecord[];
  waitingOnDependency?: number;
}

const EMPTY_BLOCK_SUMMARY: BlockSummaryRecord = {
  byReasonCode: [],
  byResolver: [],
  byEndedBy: [],
  byCategory: [],
  trend: [],
  reasonSources: {
    sent: 0,
    parsed: 0,
    missing: 0,
    notRecorded: 0,
    missingByMethod: [],
  },
};

// ─── Task store double ────────────────────────────────────────────────────────
//
// Window-filtering helpers (`taskAnchor`, `prAnchor`, `inWindow`) live in
// task-store-client.ts so the cassette double and the live HTTP client apply
// byte-identical date-range filtering — the double must mirror production, not
// reimplement it.

/** Owning account of a seeded row, when the fixture carries one. */
function accountOf(row: object): string | undefined {
  return (row as { accountId?: string }).accountId;
}

/**
 * Account filter of the live store: no `accountId` = unrestricted; with one,
 * only rows owned by that account (rows with no account never match).
 */
function inAccount(row: object, accountId: string | undefined): boolean {
  return !accountId || accountOf(row) === accountId;
}

export class RecordedTaskStoreClient implements TaskStoreClient {
  constructor(
    private readonly tasks: TaskRecord[],
    private readonly prs: PrRecord[],
    private readonly coverage: CoverageSnapshotRecord[] = [],
    private readonly systemCrons: SystemCronRecord[] = [],
    /**
     * Cron-origin tasks served only by listCronTasks (SCM-8.4), kept apart
     * from `tasks` so they don't perturb the task-window metrics.
     */
    private readonly cronTasks: TaskRecord[] = [],
    /** Canned GET /readiness/summary body (RDY-5.1). */
    private readonly readiness: ReadinessSummaryRecord = EMPTY_READINESS,
    /**
     * Honor the `fields` projection the live client requests: rows are cut
     * down to the TaskRecord/PrRecord keys. `false` serves full-width rows.
     */
    private readonly projected: boolean = true,
    /** Canned GET /readiness/catalogue body (RDY-15.2). */
    private readonly catalogue: ReadinessCatalogueRecord = EMPTY_CATALOGUE,
    /** Canned GET /sessions?state=waiting rows (rows may carry accountId). */
    private readonly waitingSessions: WaitingSessionRecord[] = [],
    /** Rows per page served by exportTaskPages (small, to exercise paging). */
    private readonly exportPageSize: number = 2,
    /** Canned GET /documents rows (rows may carry accountId). */
    private readonly documents: PlanDocumentRecord[] = [],
    /** Canned GET /review-passes/summary body (metrics-quality-tab 5.6). */
    private readonly reviewPasses: ReviewPassSummaryRecord = { reviewers: [] },
    /** Canned GET /documents?kind=spec rows (rows may carry accountId). */
    private readonly specs: SpecDocumentRecord[] = [],
    /** Canned GET /verification-checks/summary rows (metrics-quality-tab 5.4). */
    private readonly verificationChecks: VerificationCheckSummaryRecord["checks"] = [],
    /**
     * Canned GET /task-summaries/edited-after-planning body. An Error is
     * thrown instead, to replay a failed call. The default replays a missing
     * summary (the store's 404).
     */
    private readonly editedAfterPlanning:
      | EditedAfterPlanningRecord
      | Error = new TaskStoreClientError(
      404,
      "no edited-after-planning summary",
    ),
    /** Canned GET /review-findings rows (rows may carry accountId), oldest first. */
    private readonly reviewFindings: ReviewFindingRecord[] = [],
    /**
     * Per-plan edited-after-planning bodies keyed by planDocumentId (an Error
     * replays a failed call). A plan not listed here gets the window body.
     */
    private readonly editedAfterPlanningByPlan: Record<
      string,
      EditedAfterPlanningRecord | Error
    > = {},
    /** Canned GET /review-passes/sibling-usage rows (rows may carry accountId), oldest first. */
    private readonly siblingUsage: SiblingUsageRecord[] = [],
    /** Canned GET /review-findings/advisory-siblings rows (rows may carry accountId), oldest first. */
    private readonly advisorySiblings: AdvisorySiblingFindingRecord[] = [],
    /** Canned GET /prs/:id/review-passes pass rows, keyed by PR record id. */
    private readonly passVersionsByPr: Record<
      string,
      ReviewPassVersionRecord[]
    > = {},
    /** Canned block-episode reads (Quality tab: blocked work). */
    private readonly blocks: RecordedBlocks = {},
  ) {}

  /** The canned summary; the double does not re-aggregate. */
  async getBlockSummary(
    _params: BlockEpisodeQuery,
  ): Promise<BlockSummaryRecord> {
    return this.blocks.summary ?? EMPTY_BLOCK_SUMMARY;
  }

  /** Episodes filtered like the live list, cut into pages of `exportPageSize`. */
  async *listBlockEpisodePages(
    params: BlockEpisodeQuery & { reasonCode?: string },
  ): AsyncGenerator<BlockEpisodeRecord[], void, undefined> {
    const rows = (this.blocks.episodes ?? []).filter(
      (e) =>
        inAccount(e, params.accountId) &&
        matchesRepo(e.repo, params.repo) &&
        (!params.subjectKind || e.subjectKind === params.subjectKind) &&
        (!params.reasonCode || e.reasonCode === params.reasonCode) &&
        inWindow(e.startTime, params),
    );
    for (let i = 0; i < rows.length; i += this.exportPageSize) {
      yield rows.slice(i, i + this.exportPageSize);
    }
  }

  async getWaitingOnDependencyCount(_params: AccountScope): Promise<number> {
    return this.blocks.waitingOnDependency ?? 0;
  }

  /** Tasks created in [from, to], like the live store's createdFrom/createdTo, stage-projected. */
  async listStageTasks(params: {
    from: string;
    to: string;
    repo?: string;
    accountId?: string;
  }): Promise<StageTaskRecord[]> {
    const from = Date.parse(params.from);
    const to = Date.parse(params.to);
    const rows = this.tasks.filter((t) => {
      if (!inAccount(t, params.accountId)) return false;
      if (!matchesRepo(t.repo, params.repo)) return false;
      if (((t as { kind?: string }).kind ?? "dev") !== "dev") return false;
      const created = t.createdAt ? Date.parse(t.createdAt) : Number.NaN;
      return created >= from && created <= to;
    });
    return (
      this.projected ? projectRows(rows, STAGE_TASK_FIELDS) : rows
    ) as StageTaskRecord[];
  }

  /** PRs in [from, to] by the listPrs anchor, stage-projected. */
  async listStagePrs(params: {
    from?: string;
    to?: string;
    repo?: string;
    accountId?: string;
  }): Promise<StagePrRecord[]> {
    const rows = this.prs.filter(
      (p) =>
        inAccount(p, params.accountId) &&
        matchesRepo(p.repo, params.repo) &&
        inWindow(prAnchor(p), params),
    );
    return (
      this.projected ? projectRows(rows, STAGE_PR_FIELDS) : rows
    ) as StagePrRecord[];
  }

  /** PRs placed in [from, to] by their verdict anchor, quality-projected. */
  async listQualityPrs(params: {
    from: string;
    to: string;
    repo?: string;
    accountId?: string;
    extraFields?: readonly string[];
  }): Promise<QualityPrRecord[]> {
    const rows = this.prs.filter(
      (p) =>
        inAccount(p, params.accountId) &&
        matchesRepo(p.repo, params.repo) &&
        inWindow(qualityPrAnchor(p as QualityPrRecord), params),
    );
    return (
      this.projected
        ? projectRows(rows, [
            ...QUALITY_PR_FIELDS,
            ...(params.extraFields ?? []),
          ])
        : rows
    ) as QualityPrRecord[];
  }

  async listSpecs(params?: AccountScope): Promise<SpecDocumentRecord[]> {
    return this.specs.filter((s) => inAccount(s, params?.accountId));
  }

  /**
   * Plan route task read: windowed like listTasks and cut down to the plan
   * route's own field list. Rows may carry planDocumentId/specDocumentId.
   */
  async listPlanTasks(params: {
    from?: string;
    to?: string;
    repo?: string;
    accountId?: string;
  }): Promise<PlanTaskRecord[]> {
    const rows = this.tasks.filter(
      (t) =>
        inAccount(t, params.accountId) &&
        matchesRepo(t.repo, params.repo) &&
        inWindow(taskAnchor(t), params),
    );
    return this.projected
      ? (projectRows(rows, PLAN_TASK_FIELDS) as PlanTaskRecord[])
      : (rows as PlanTaskRecord[]);
  }

  /** Every PR cut down to the join key and verdict fields; no window. */
  async listVerdictPrs(params?: AccountScope): Promise<VerdictPrRecord[]> {
    const rows = this.prs.filter((p) => inAccount(p, params?.accountId));
    return (
      this.projected ? projectRows(rows, VERDICT_PR_FIELDS) : rows
    ) as VerdictPrRecord[];
  }

  /** All plan documents of the account, in one unpaged answer. */
  async listPlanDocuments(
    params?: AccountScope,
  ): Promise<PlanDocumentRecord[]> {
    return this.documents.filter((d) => inAccount(d, params?.accountId));
  }

  /**
   * Export read double: every task plus the cron-origin tasks, narrowed to the
   * account like the live store, projected to the export field list and cut
   * into pages of `exportPageSize`.
   */
  async *exportTaskPages(
    params?: AccountScope,
  ): AsyncGenerator<ExportTaskRecord[], void, undefined> {
    const seen = new Set<string>();
    const rows = [...this.tasks, ...this.cronTasks].filter((t) => {
      if (seen.has(t.id) || !inAccount(t, params?.accountId)) return false;
      seen.add(t.id);
      return true;
    });
    const projected = projectRows(
      rows,
      EXPORT_TASK_FIELDS,
    ) as ExportTaskRecord[];
    for (let i = 0; i < projected.length; i += this.exportPageSize) {
      yield projected.slice(i, i + this.exportPageSize);
    }
  }

  /** Export read double: the account's PRs projected and cut into pages of `exportPageSize`. */
  async *exportPrPages(params?: {
    repo?: string;
    accountId?: string;
    updatedSince?: string;
  }): AsyncGenerator<ExportPrRecord[], void, undefined> {
    const rows = this.prs.filter(
      (p) =>
        inAccount(p, params?.accountId) && matchesRepo(p.repo, params?.repo),
    );
    const projected = (
      this.projected ? projectRows(rows, EXPORT_PR_FIELDS) : rows
    ) as ExportPrRecord[];
    for (let i = 0; i < projected.length; i += this.exportPageSize) {
      yield projected.slice(i, i + this.exportPageSize);
    }
  }

  /** Review passes of one PR (canned by PR record id; none for an unknown PR). */
  async reviewPassVersions(params: {
    prRecordId: string;
    accountId?: string;
  }): Promise<ReviewPassVersionRecord[]> {
    return this.passVersionsByPr[params.prRecordId] ?? [];
  }

  /** Export read double: findings in [from, to) cut into pages of `exportPageSize`. */
  async *exportReviewFindingPages(params?: {
    repo?: string;
    accountId?: string;
    from?: string;
    to?: string;
  }): AsyncGenerator<ReviewFindingRecord[], void, undefined> {
    const from = params?.from ? Date.parse(params.from) : undefined;
    const to = params?.to ? Date.parse(params.to) : undefined;
    const rows = this.reviewFindings.filter((f) => {
      if (!inAccount(f, params?.accountId)) return false;
      if (!matchesRepo(f.repo, params?.repo)) return false;
      const t = Date.parse(f.createdAt);
      if (from !== undefined && t < from) return false;
      if (to !== undefined && t >= to) return false;
      return true;
    });
    for (let i = 0; i < rows.length; i += this.exportPageSize) {
      yield rows.slice(i, i + this.exportPageSize);
    }
  }

  private projectTasks(rows: TaskRecord[]): TaskRecord[] {
    return this.projected ? projectRows(rows, TASK_RECORD_FIELDS) : rows;
  }

  private projectPrs(rows: PrRecord[]): PrRecord[] {
    return this.projected ? projectRows(rows, PR_RECORD_FIELDS) : rows;
  }

  async getReadinessSummary(
    params?: AccountScope & { changeWindowDays?: number },
  ): Promise<ReadinessSummaryRecord> {
    // Like the live store, echo the requested window in the response.
    return params?.changeWindowDays === undefined
      ? this.readiness
      : { ...this.readiness, changeWindowDays: params.changeWindowDays };
  }

  async getReadinessCatalogue(): Promise<ReadinessCatalogueRecord> {
    return this.catalogue;
  }

  async getReviewPassSummary(
    _params?: ReviewPassSummaryQuery,
  ): Promise<ReviewPassSummaryRecord> {
    return this.reviewPasses;
  }

  /** Rows created in [from, to), like the live store's since/until. */
  async listSiblingUsage(params: SiblingUsageQuery) {
    return this.siblingUsage.filter(
      (r) =>
        inAccount(r, params.accountId) &&
        matchesRepo(r.repo, params.repo) &&
        r.createdAt >= params.from &&
        r.createdAt < params.to,
    );
  }

  /** Findings created in [from, to): the live client's walk stops at `to`. */
  async listAdvisorySiblingFindings(params: SiblingUsageQuery) {
    return this.advisorySiblings.filter(
      (r) =>
        inAccount(r, params.accountId) &&
        matchesRepo(r.repo, params.repo) &&
        r.createdAt >= params.from &&
        r.createdAt < params.to,
    );
  }

  async getVerificationCheckSummary(
    params: VerificationCheckSummaryQuery,
  ): Promise<VerificationCheckSummaryRecord> {
    return {
      from: params.from,
      to: params.to,
      checks: this.verificationChecks,
    };
  }

  async getEditedAfterPlanning(
    params: EditedAfterPlanningQuery,
  ): Promise<EditedAfterPlanningRecord> {
    const planned =
      params.planDocumentId === undefined
        ? undefined
        : this.editedAfterPlanningByPlan[params.planDocumentId];
    if (planned instanceof Error) throw planned;
    if (planned) return planned;
    if (this.editedAfterPlanning instanceof Error)
      throw this.editedAfterPlanning;
    return this.editedAfterPlanning;
  }

  async listWaitingSessions(
    params?: AccountScope,
  ): Promise<WaitingSessionRecord[]> {
    return this.waitingSessions.filter((s) => inAccount(s, params?.accountId));
  }

  async listSystemCrons(params?: AccountScope): Promise<SystemCronRecord[]> {
    return this.systemCrons.filter(
      (d) => !params?.accountId || d.accountId === params.accountId,
    );
  }

  async listCronTasks(query: CronTaskQuery): Promise<TaskRecord[]> {
    const from = Date.parse(query.createdFrom);
    const to = Date.parse(query.createdTo);
    return this.projectTasks(
      [...this.tasks, ...this.cronTasks].filter((t) => {
        if (!inAccount(t, query.accountId)) return false;
        if (t.originKind !== "cron" || t.originRef !== query.originRef)
          return false;
        const created = t.createdAt ? Date.parse(t.createdAt) : Number.NaN;
        return created >= from && created <= to;
      }),
    );
  }

  async listPrsUpdatedSince(
    _since: string,
    params?: AccountScope,
  ): Promise<PrRecord[]> {
    return this.projectPrs(
      this.prs.filter((p) => inAccount(p, params?.accountId)),
    );
  }

  async listTasks(params: {
    from?: string;
    to?: string;
    status?: string;
    repo?: string;
    accountId?: string;
  }): Promise<TaskRecord[]> {
    return this.projectTasks(
      this.tasks.filter((t) => {
        if (!inAccount(t, params.accountId)) return false;
        if (params.status && t.status !== params.status) return false;
        if (!matchesRepo(t.repo, params.repo)) return false;
        return inWindow(taskAnchor(t), params);
      }),
    );
  }

  async listPrs(params: {
    from?: string;
    to?: string;
    reviewState?: string;
    repo?: string;
    state?: string;
    accountId?: string;
  }): Promise<PrRecord[]> {
    return this.projectPrs(
      this.prs.filter((p) => {
        if (!inAccount(p, params.accountId)) return false;
        if (params.reviewState && p.reviewState !== params.reviewState)
          return false;
        if (params.state && p.state !== params.state) return false;
        if (!matchesRepo(p.repo, params.repo)) return false;
        return inWindow(prAnchor(p), params);
      }),
    );
  }

  async listLatestCoverage(params: {
    repo?: string;
    accountId?: string;
  }): Promise<CoverageSnapshotRecord[]> {
    // Like the live store, one row per (account, repo): a repo that has
    // snapshots in two accounts appears twice when no account is selected.
    const newest = new Map<string, CoverageSnapshotRecord>();
    for (const s of this.coverage) {
      if (!inAccount(s, params.accountId)) continue;
      if (!matchesRepo(s.repo, params.repo)) continue;
      const key = `${accountOf(s) ?? ""}\0${s.repo}`;
      const cur = newest.get(key);
      if (!cur || s.measuredAt > cur.measuredAt) newest.set(key, s);
    }
    return [...newest.values()].sort((a, b) => a.repo.localeCompare(b.repo));
  }

  async listCoverageHistory(params: {
    repo?: string;
    since?: string;
    limit?: number;
    accountId?: string;
  }): Promise<CoverageSnapshotRecord[]> {
    const since =
      params.since === undefined ? undefined : new Date(params.since).getTime();
    const rows = this.coverage
      .filter(
        (s) =>
          inAccount(s, params.accountId) &&
          matchesRepo(s.repo, params.repo) &&
          (since === undefined || new Date(s.measuredAt).getTime() >= since),
      )
      .sort((a, b) => b.measuredAt.localeCompare(a.measuredAt));
    return params.limit === undefined ? rows : rows.slice(0, params.limit);
  }
}

// ─── Call-counting decorator ─────────────────────────────────────────────────

type TaskStoreMethod = {
  [K in keyof TaskStoreClient]: TaskStoreClient[K] extends (
    ...args: never[]
  ) => unknown
    ? K
    : never;
}[keyof TaskStoreClient];

/**
 * Decorates any TaskStoreClient (typically a RecordedTaskStoreClient) and
 * records every upstream read — method name plus params — so tests can assert
 * how many requests a provider actually issued, with no global mocking.
 */
export class CallCountingTaskStoreClient implements TaskStoreClient {
  readonly calls: Array<{ method: TaskStoreMethod; params: unknown }> = [];

  constructor(private readonly inner: TaskStoreClient) {}

  /** Number of calls made to `method` so far. */
  count(method: TaskStoreMethod): number {
    return this.calls.filter((c) => c.method === method).length;
  }

  private record(method: TaskStoreMethod, params: unknown): void {
    this.calls.push({ method, params });
  }

  listTasks(params: Parameters<TaskStoreClient["listTasks"]>[0]) {
    this.record("listTasks", params);
    return this.inner.listTasks(params);
  }

  listPlanTasks(params: Parameters<TaskStoreClient["listPlanTasks"]>[0]) {
    this.record("listPlanTasks", params);
    return this.inner.listPlanTasks(params);
  }

  listVerdictPrs(params?: AccountScope) {
    this.record("listVerdictPrs", params);
    return this.inner.listVerdictPrs(params);
  }

  listPlanDocuments(params?: AccountScope) {
    this.record("listPlanDocuments", params);
    return this.inner.listPlanDocuments(params);
  }

  exportTaskPages(params?: AccountScope) {
    this.record("exportTaskPages", params);
    return this.inner.exportTaskPages(params);
  }

  exportPrPages(params?: Parameters<TaskStoreClient["exportPrPages"]>[0]) {
    this.record("exportPrPages", params);
    return this.inner.exportPrPages(params);
  }

  exportReviewFindingPages(
    params?: Parameters<TaskStoreClient["exportReviewFindingPages"]>[0],
  ) {
    this.record("exportReviewFindingPages", params);
    return this.inner.exportReviewFindingPages(params);
  }

  reviewPassVersions(
    params: Parameters<NonNullable<TaskStoreClient["reviewPassVersions"]>>[0],
  ) {
    // Not recorded: optional methods sit outside TaskStoreMethod, and no test
    // counts pass reads.
    return this.inner.reviewPassVersions?.(params) ?? Promise.resolve([]);
  }

  listPrs(params: Parameters<TaskStoreClient["listPrs"]>[0]) {
    this.record("listPrs", params);
    return this.inner.listPrs(params);
  }

  listStageTasks(params: Parameters<TaskStoreClient["listStageTasks"]>[0]) {
    this.record("listStageTasks", params);
    return this.inner.listStageTasks(params);
  }

  listStagePrs(params: Parameters<TaskStoreClient["listStagePrs"]>[0]) {
    this.record("listStagePrs", params);
    return this.inner.listStagePrs(params);
  }

  listQualityPrs(params: Parameters<TaskStoreClient["listQualityPrs"]>[0]) {
    this.record("listQualityPrs", params);
    return this.inner.listQualityPrs(params);
  }

  listSpecs(params?: AccountScope) {
    this.record("listSpecs", params);
    return this.inner.listSpecs(params);
  }

  listSystemCrons(params?: AccountScope) {
    this.record("listSystemCrons", params);
    return this.inner.listSystemCrons(params);
  }

  listCronTasks(query: CronTaskQuery) {
    this.record("listCronTasks", query);
    return this.inner.listCronTasks(query);
  }

  listPrsUpdatedSince(
    since: string,
    params?: Parameters<TaskStoreClient["listPrsUpdatedSince"]>[1],
  ) {
    this.record("listPrsUpdatedSince", since);
    return this.inner.listPrsUpdatedSince(since, params);
  }

  listLatestCoverage(
    params: Parameters<TaskStoreClient["listLatestCoverage"]>[0],
  ) {
    this.record("listLatestCoverage", params);
    return this.inner.listLatestCoverage(params);
  }

  listCoverageHistory(
    params: Parameters<TaskStoreClient["listCoverageHistory"]>[0],
  ) {
    this.record("listCoverageHistory", params);
    return this.inner.listCoverageHistory(params);
  }

  listWaitingSessions(params?: AccountScope) {
    this.record("listWaitingSessions", params);
    return this.inner.listWaitingSessions(params);
  }

  getReadinessSummary(params?: AccountScope & { changeWindowDays?: number }) {
    this.record("getReadinessSummary", params);
    return this.inner.getReadinessSummary(params);
  }

  getReadinessCatalogue() {
    this.record("getReadinessCatalogue", undefined);
    return this.inner.getReadinessCatalogue();
  }

  getReviewPassSummary(params?: ReviewPassSummaryQuery) {
    this.record("getReviewPassSummary", params);
    return this.inner.getReviewPassSummary(params);
  }

  listSiblingUsage(params: SiblingUsageQuery) {
    this.record("listSiblingUsage", params);
    return this.inner.listSiblingUsage(params);
  }

  listAdvisorySiblingFindings(params: SiblingUsageQuery) {
    this.record("listAdvisorySiblingFindings", params);
    return this.inner.listAdvisorySiblingFindings(params);
  }

  getBlockSummary(params: BlockEpisodeQuery) {
    this.record("getBlockSummary", params);
    return this.inner.getBlockSummary(params);
  }

  listBlockEpisodePages(
    params: Parameters<TaskStoreClient["listBlockEpisodePages"]>[0],
  ) {
    this.record("listBlockEpisodePages", params);
    return this.inner.listBlockEpisodePages(params);
  }

  getWaitingOnDependencyCount(
    params: Parameters<TaskStoreClient["getWaitingOnDependencyCount"]>[0],
  ) {
    this.record("getWaitingOnDependencyCount", params);
    return this.inner.getWaitingOnDependencyCount(params);
  }

  getVerificationCheckSummary(params: VerificationCheckSummaryQuery) {
    this.record("getVerificationCheckSummary", params);
    return this.inner.getVerificationCheckSummary(params);
  }

  getEditedAfterPlanning(params: EditedAfterPlanningQuery) {
    this.record("getEditedAfterPlanning", params);
    return this.inner.getEditedAfterPlanning(params);
  }
}

// ─── Admin metrics double ─────────────────────────────────────────────────────

export class RecordedAdminMetricsClient implements AdminMetricsClient {
  constructor(
    private readonly cron: CronRunTokenStats,
    private readonly adherence: AdherenceSummary = {
      from: null,
      to: null,
      accountId: null,
      commands: [],
    },
  ) {}

  async cronRunTokenStats(): Promise<CronRunTokenStats> {
    return this.cron;
  }

  async adherenceSummary(): Promise<AdherenceSummary> {
    return this.adherence;
  }
}

// ─── Faulting double for graceful degradation tests ─────────────────────────

export class FaultingCronAdminMetricsClient implements AdminMetricsClient {
  async cronRunTokenStats(): Promise<CronRunTokenStats> {
    throw new AdminMetricsClientError(500, "cron stats endpoint failed");
  }

  async adherenceSummary(): Promise<AdherenceSummary> {
    throw new AdminMetricsClientError(500, "adherence endpoint failed");
  }
}

// ─── Paginated /prs transport double ─────────────────────────────────────────

/** One recorded `/prs` page: the rows plus the keyset `nextCursor`. */
export interface RecordedPrsPage {
  prs: PrRecord[];
  nextCursor: string | null;
}

/**
 * A `FetchLike` that replays recorded `GET /prs` pages keyed by `?cursor=`
 * (first page = no cursor), exactly like the live keyset contract. Injected
 * into HttpTaskStoreClient so the real pagination + windowing code runs with
 * no network and no global.fetch override. `requests` records every URL hit
 * and `headers` the headers sent, so tests can assert on pagination.
 */
export function createRecordedPrsFetch(
  pagesByCursor: Record<string, RecordedPrsPage>,
  emptyTasks: TaskRecord[] = [],
): FetchLike & { requests: string[] } {
  const requests: string[] = [];
  const fn = (async (input: string) => {
    requests.push(input);
    const url = new URL(input);
    let body: unknown;
    if (url.pathname.endsWith("/prs")) {
      const page = pagesByCursor[url.searchParams.get("cursor") ?? ""];
      // Apply the anchor window as the store does (the client no longer does).
      const from = url.searchParams.get("anchorFrom") ?? undefined;
      const to = url.searchParams.get("anchorTo") ?? undefined;
      body = page
        ? {
            ...page,
            prs: page.prs.filter((p) => inWindow(prAnchor(p), { from, to })),
          }
        : { prs: [], nextCursor: null };
    } else if (url.pathname.endsWith("/tasks")) {
      body = { tasks: emptyTasks, nextCursor: null };
    } else {
      body = {};
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(body),
      json: async () => body,
    };
  }) as FetchLike & { requests: string[] };
  fn.requests = requests;
  return fn;
}

// ─── Recorded live-shape /prs pages (clean first review) ─────────────────────
// Clock 2026-06-10T12:00Z. LA windows: today 2026-06-10T07:00Z..06-11T06:59Z,
// 7d from 2026-06-04T07:00Z, 30d from 2026-05-12T07:00Z.

const recordedPr = (
  id: string,
  createdAt: string,
  mergedAt: string | null,
  opts: {
    origin?: NonNullable<PrRecord["origin"]>;
    reviewCycles: number;
    patchCycles: number;
  },
): PrRecord => ({
  id,
  repo: "org/alpha",
  reviewState: "approved",
  createdAt,
  mergedAt,
  state: mergedAt ? "merged" : "open",
  origin: opts.origin ?? "shipwright",
  reviewCycles: opts.reviewCycles,
  patchCycles: opts.patchCycles,
});

/**
 * Live-shape rows: merged rows carry mergedAt, open rows only createdAt.
 * Clean-first-review denominator = merged + shipwright origin + reviewCycles>=1
 * (p1, p3, p7); numerator additionally needs patchCycles = 0 (p1, p7).
 */
export const PAGE_1: RecordedPrsPage = {
  nextCursor: "cursor-2",
  prs: [
    // merged today (created long before: anchor must be mergedAt); clean
    recordedPr("p1", "2026-06-01T04:30:00.000Z", "2026-06-10T15:00:00.000Z", {
      reviewCycles: 1,
      patchCycles: 0,
    }),
    // open, created today: excluded (not merged)
    recordedPr("p2", "2026-06-10T10:00:00.000Z", null, {
      reviewCycles: 1,
      patchCycles: 0,
    }),
    // merged within 7d, reviewed then patched: denominator only
    recordedPr("p3", "2026-06-05T01:00:00.000Z", "2026-06-06T05:00:00.000Z", {
      reviewCycles: 2,
      patchCycles: 1,
    }),
    // merged within 7d, human origin: excluded
    recordedPr("p4", "2026-06-07T01:00:00.000Z", "2026-06-08T05:00:00.000Z", {
      origin: "human",
      reviewCycles: 1,
      patchCycles: 0,
    }),
  ],
};
export const PAGE_2: RecordedPrsPage = {
  nextCursor: null,
  prs: [
    // merged within 7d, never reviewed: excluded
    recordedPr("p5", "2026-06-09T01:00:00.000Z", "2026-06-09T05:00:00.000Z", {
      reviewCycles: 0,
      patchCycles: 0,
    }),
    // open, created within 30d only: excluded
    recordedPr("p6", "2026-05-20T01:00:00.000Z", null, {
      reviewCycles: 1,
      patchCycles: 0,
    }),
    // merged within 30d only; clean
    recordedPr("p7", "2026-05-15T01:00:00.000Z", "2026-05-16T05:00:00.000Z", {
      reviewCycles: 1,
      patchCycles: 0,
    }),
    // outside every window
    recordedPr("p8", "2026-04-01T01:00:00.000Z", "2026-04-02T05:00:00.000Z", {
      reviewCycles: 1,
      patchCycles: 0,
    }),
  ],
};
