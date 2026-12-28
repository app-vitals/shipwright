/**
 * metrics/src/fixtures/task-store-standin.ts
 * Seeded task-store stand-in for the page-load budget check.
 *
 * Serves GET /tasks and GET /prs over real HTTP with the task store's keyset
 * pagination (`nextCursor`), `fields` projection and `limit` ceiling (1000,
 * projected only), behind the real HttpTaskStoreClient. The data set is a pure
 * function of (seed, anchor), so two runs with the same inputs are
 * byte-identical. No artificial latency. Counts list requests so a budget test
 * can assert page counts. Binds to loopback only and never targets a deployed
 * environment.
 */

import type { PrRecord, TaskRecord } from "../lib/task-store-client.ts";

export const STANDIN_TASK_COUNT = 4_000;
export const STANDIN_PR_COUNT = 11_000;
export const STANDIN_DAYS = 90;
export const STANDIN_MAX_LIMIT = 1_000;
export const STANDIN_DEFAULT_LIMIT = 50;
export const STANDIN_TOKEN = "standin-token";
export const STANDIN_DEFAULT_SEED = 20260101;

/** Rows as stored: the slim record plus the `updatedAt` the store filters on. */
export type StandInTask = TaskRecord & { updatedAt: string };
export type StandInPr = PrRecord & { updatedAt: string };

/** A plan document as GET /documents lists it (stamp fields may be null). */
export interface StandInDocument {
  id: string;
  accountId?: string;
  session: string;
  kind: "plan";
  number: 1;
  repo: string;
  pluginVersion: string | null;
  model: string | null;
  ranBy: "person" | "agent_with_person" | "agent_autonomous" | null;
}

export interface StandInDataset {
  tasks: StandInTask[];
  prs: StandInPr[];
  /** Plan documents served by GET /documents; none when omitted. */
  documents?: StandInDocument[];
}

const HOUR_MS = 3_600_000;
const REPOS = ["org/alpha", "org/beta", "org/gamma", "org/delta"] as const;
const LAYERS = ["CLI", "API", "UI", "Infra"] as const;
const MODELS = ["sonnet", "opus", "haiku"] as const;
const TASK_STATUSES = [
  "merged",
  "merged",
  "deployed",
  "done",
  "blocked",
  "in_progress",
  "pr_open",
] as const;
const REVIEW_STATES = ["approved", "approved", "posted", "pending"] as const;
const ORIGINS = ["shipwright", "ci", "dependency_bot", "human"] as const;

/** mulberry32 — small, fast, deterministic PRNG. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generate the data set. `anchor` is the ISO "now": rows are spread evenly
 * across the STANDIN_DAYS days ending at it. Rows come back sorted ascending
 * by (createdAt, id) — the order the store's keyset cursor walks.
 */
export function generateDataset(
  seed: number,
  anchor: string,
  accounts?: readonly string[],
): StandInDataset {
  const rand = prng(seed);
  const end = new Date(anchor).getTime();
  const span = STANDIN_DAYS * 24 * HOUR_MS;
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
  const iso = (ms: number) => new Date(ms).toISOString();

  const tasks: StandInTask[] = [];
  for (let i = 0; i < STANDIN_TASK_COUNT; i++) {
    // Strictly increasing createdAt; the id breaks no ties.
    const created =
      end - span + Math.floor((span * (i + 1)) / (STANDIN_TASK_COUNT + 1));
    const started = created + Math.floor(rand() * 2 * HOUR_MS);
    const status = pick(TASK_STATUSES);
    const terminal =
      status === "merged" || status === "deployed" || status === "done";
    const completed = terminal
      ? started + Math.floor((1 + rand() * 20) * HOUR_MS)
      : null;
    const prCreated =
      status === "in_progress"
        ? null
        : started + Math.floor(rand() * 4 * HOUR_MS);
    tasks.push({
      id: `SD-${Math.floor(i / 10) + 1}.${(i % 10) + 1}`,
      status,
      session: `session-${Math.floor(i / 40)}`,
      layer: pick(LAYERS),
      repo: pick(REPOS),
      hours: 1 + Math.floor(rand() * 8),
      complexity: 1 + Math.floor(rand() * 5),
      startedAt: iso(started),
      completedAt: completed === null ? null : iso(completed),
      mergedAt:
        status === "merged" && completed !== null ? iso(completed) : null,
      deployedAt:
        status === "deployed" && completed !== null
          ? iso(completed + Math.floor((1 + rand() * 5) * HOUR_MS))
          : null,
      prCreatedAt: prCreated === null ? null : iso(prCreated),
      ciFixAttempts: Math.floor(rand() * 3),
      simplifyTotal: Math.floor(rand() * 6),
      model: pick(MODELS),
      effortLevel: null,
      coverageDelta: Math.round((rand() * 4 - 1) * 100) / 100,
      simplifyDry: Math.floor(rand() * 3),
      simplifyDeadCode: Math.floor(rand() * 2),
      simplifyNaming: Math.floor(rand() * 2),
      simplifyComplexity: Math.floor(rand() * 2),
      simplifyConsistency: Math.floor(rand() * 2),
      pr: status === "in_progress" ? null : i + 1,
      source: "planning/standin/PLAN.md",
      originKind: "document",
      originRef: `doc-${Math.floor(i / 40)}`,
      planDocumentId: `doc-${Math.floor(i / 40)}`,
      specDocumentId: null,
      createdAt: iso(created),
      updatedAt: iso(completed ?? started),
    } as StandInTask);
  }

  const prs: StandInPr[] = [];
  for (let i = 0; i < STANDIN_PR_COUNT; i++) {
    const created =
      end - span + Math.floor((span * (i + 1)) / (STANDIN_PR_COUNT + 1));
    const reviewState = pick(REVIEW_STATES);
    const merged = rand() < 0.7;
    const mergedMs = merged
      ? created + Math.floor((1 + rand() * 30) * HOUR_MS)
      : null;
    const commitCount = 1 + Math.floor(rand() * 8);
    prs.push({
      id: `pr-${String(i + 1).padStart(5, "0")}`,
      repo: pick(REPOS),
      prNumber: i + 1,
      reviewState,
      state: merged ? "merged" : rand() < 0.5 ? "open" : "closed",
      origin: pick(ORIGINS),
      authorLogin: `author-${Math.floor(rand() * 12)}`,
      headRef: `feat/standin-${i + 1}`,
      title: `Stand-in change ${i + 1}`,
      createdAt: iso(created),
      prCreatedAt: iso(created),
      mergedAt: mergedMs === null ? null : iso(mergedMs),
      reviewCycles: Math.floor(rand() * 4),
      patchCycles: Math.floor(rand() * 3),
      commitCount,
      commitsDocsRefresh: Math.floor(rand() * 2),
      commitsReviewPatch: Math.floor(rand() * 2),
      commitsCiFix: Math.floor(rand() * 2),
      commitsImplementation: commitCount,
      // Verdict fields derive from the index, not the random stream, so the
      // rest of the data set is unchanged by their presence.
      ...standInVerdict(i, merged),
      updatedAt: iso(mergedMs ?? created),
    } as StandInPr);
  }
  // Opt-in multi-account ownership, assigned after generation so the random
  // stream (and every default data set) is unchanged.
  if (accounts?.length) {
    const owner = (i: number) => accounts[i % accounts.length];
    tasks.forEach((t, i) => {
      (t as Record<string, unknown>).accountId = owner(i);
    });
    prs.forEach((p, i) => {
      (p as Record<string, unknown>).accountId = owner(i);
    });
  }
  // One plan document per 40 tasks (the originRef above); every third is
  // unstamped, like plans registered before stamping shipped.
  const documents: StandInDocument[] = [];
  for (let n = 0; n < Math.ceil(STANDIN_TASK_COUNT / 40); n++) {
    const stamped = n % 3 !== 2;
    documents.push({
      id: `doc-${n}`,
      ...(accounts?.length
        ? { accountId: accounts[(n * 40) % accounts.length] }
        : {}),
      session: `session-${n}`,
      kind: "plan",
      number: 1,
      repo: REPOS[n % REPOS.length],
      pluginVersion: stamped ? `1.${n % 5}.0` : null,
      model: stamped ? MODELS[n % MODELS.length] : null,
      ranBy: stamped ? "person" : null,
    });
  }
  return { tasks, prs, documents };
}

/** Deterministic quality verdict for PR `i` (merged PRs get a final one). */
function standInVerdict(i: number, merged: boolean) {
  const none = {
    verdictOutcome: null,
    verdictCommits: null,
    verdictCi: null,
    verdictReview: null,
  };
  if (!merged)
    return i % 4 === 0
      ? { ...none, verdictOutcome: "closed_without_merge" }
      : none;
  switch (i % 5) {
    case 0:
    case 1:
    case 2:
      return {
        verdictOutcome: "perfect",
        verdictCommits: "pass",
        verdictCi: "pass",
        verdictReview: "pass",
      };
    case 3:
      return {
        verdictOutcome: "missed",
        verdictCommits: "miss",
        verdictCi: "pass",
        verdictReview: "unknown",
      };
    default:
      return { ...none, verdictOutcome: "blank", verdictCommits: "unknown" };
  }
}

/** Canonical serialisation, used to compare two generations byte for byte. */
export function serializeDataset(d: StandInDataset): string {
  return JSON.stringify(d);
}

// ─── Server ───────────────────────────────────────────────────────────────────

export interface StandInRequestCounts {
  tasks: number;
  prs: number;
  total: number;
}

export interface StandIn {
  /** Base URL, e.g. http://127.0.0.1:41234 */
  url: string;
  token: string;
  dataset: StandInDataset;
  /** List requests received since boot or the last reset. */
  requestCounts(): StandInRequestCounts;
  resetRequestCounts(): void;
  /** Query strings of the list requests received (without the leading `?`). */
  requestQueries(): string[];
  stop(): void;
}

export interface StandInOptions {
  seed?: number;
  /** ISO "now" the data set is anchored to. Defaults to the current time. */
  anchor?: string;
  /**
   * Account ids rows are dealt across round-robin. Rows then carry an
   * `accountId` and `?accountId=` narrows to one account (as the live store
   * does for an admin token); without it, every row is returned.
   */
  accounts?: readonly string[];
  /**
   * Serve this data set instead of the generated one (e.g. the hand-built
   * two-account fixture). Rows must carry `updatedAt`; `seed`/`accounts` are
   * ignored.
   */
  dataset?: StandInDataset;
  /** 0 picks a free port. */
  port?: number;
  token?: string;
}

type Row = Record<string, unknown> & {
  id: string;
  createdAt: string;
  updatedAt: string;
};

const encodeCursor = (r: Row) =>
  Buffer.from(`${r.createdAt}|${r.id}`).toString("base64url");

function decodeCursor(raw: string): { createdAt: string; id: string } | null {
  const s = Buffer.from(raw, "base64url").toString();
  const i = s.indexOf("|");
  if (i < 1) return null;
  return { createdAt: s.slice(0, i), id: s.slice(i + 1) };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const FILTERS = {
  tasks: ["status", "repo", "originKind", "originRef", "accountId"],
  prs: ["reviewState", "state", "repo", "accountId"],
} as const;

function listRoute(
  kind: "tasks" | "prs",
  rows: readonly Row[],
  url: URL,
): Response {
  const q = url.searchParams;
  const allowed = new Set<string>([
    ...FILTERS[kind],
    "updatedSince",
    "createdFrom",
    "createdTo",
    "anchorFrom",
    "anchorTo",
    "fields",
    "limit",
    "cursor",
  ]);
  for (const k of q.keys()) {
    if (!allowed.has(k))
      return json({ error: `Unknown query param: ${k}` }, 400);
  }

  const fieldsRaw = q.get("fields");
  let fields: string[] | null = null;
  if (fieldsRaw) {
    fields = fieldsRaw.split(",").filter(Boolean);
    const known = new Set(
      Object.keys(rows[0] ?? {}).filter((k) => k !== "updatedAt"),
    );
    const bad = fields.find((f) => !known.has(f));
    if (bad) return json({ error: `Unknown field: ${bad}` }, 400);
  }

  const limitRaw = q.get("limit");
  let limit = STANDIN_DEFAULT_LIMIT;
  if (limitRaw !== null) {
    limit = Number.parseInt(limitRaw, 10);
    if (!Number.isInteger(limit) || limit < 1)
      return json({ error: "Invalid limit" }, 400);
    // The store only allows the large page when the response is projected.
    const max = fields ? STANDIN_MAX_LIMIT : STANDIN_DEFAULT_LIMIT;
    if (limit > max) return json({ error: `limit must be <= ${max}` }, 400);
  }

  let cursor: { createdAt: string; id: string } | null = null;
  const cursorRaw = q.get("cursor");
  if (cursorRaw) {
    cursor = decodeCursor(cursorRaw);
    if (!cursor) return json({ error: "Malformed cursor" }, 400);
  }

  const updatedSince = q.get("updatedSince");
  const createdFrom = q.get("createdFrom");
  const createdTo = q.get("createdTo");
  const anchorFrom = q.get("anchorFrom");
  const anchorTo = q.get("anchorTo");
  const repos = q.getAll("repo");
  const matches = rows.filter((r) => {
    for (const f of FILTERS[kind]) {
      // `repo` is repeatable: a row matches any of the listed repos.
      if (f === "repo") {
        if (repos.length > 0 && !repos.includes(r.repo as string)) return false;
        continue;
      }
      const v = q.get(f);
      // A data set without account ownership is unrestricted: `?accountId=`
      // only narrows rows the stand-in dealt across accounts.
      if (f === "accountId" && !("accountId" in r)) continue;
      if (v && r[f] !== v) return false;
    }
    if (updatedSince && r.updatedAt < updatedSince) return false;
    if (anchorFrom || anchorTo) {
      const anchor = (
        kind === "tasks"
          ? (r.completedAt ?? r.mergedAt ?? r.startedAt ?? r.createdAt)
          : (r.mergedAt ?? r.createdAt)
      ) as string | null | undefined;
      const t = anchor ? Date.parse(anchor) : Number.NaN;
      if (Number.isNaN(t)) return false;
      if (anchorFrom && t < Date.parse(anchorFrom)) return false;
      if (anchorTo && t > Date.parse(anchorTo)) return false;
    }
    if (createdFrom && r.createdAt < createdFrom) return false;
    if (createdTo && r.createdAt > createdTo) return false;
    if (cursor) {
      if (r.createdAt < cursor.createdAt) return false;
      if (r.createdAt === cursor.createdAt && r.id <= cursor.id) return false;
    }
    return true;
  });

  const page = matches.slice(0, limit);
  const nextCursor =
    matches.length > limit ? encodeCursor(page[page.length - 1]) : null;
  const out = page.map((r) => {
    const { updatedAt: _u, ...rest } = r;
    if (!fields) return rest;
    const p: Record<string, unknown> = { id: r.id };
    for (const f of fields) p[f] = rest[f];
    return p;
  });
  return json({ [kind]: out, total: matches.length, limit, nextCursor });
}

/** Boot the stand-in on loopback. Caller owns `stop()`. */
export function startTaskStoreStandIn(opts: StandInOptions = {}): StandIn {
  const token = opts.token ?? STANDIN_TOKEN;
  const dataset =
    opts.dataset ??
    generateDataset(
      opts.seed ?? STANDIN_DEFAULT_SEED,
      opts.anchor ?? new Date().toISOString(),
      opts.accounts,
    );
  const queries: string[] = [];
  const counts: StandInRequestCounts = { tasks: 0, prs: 0, total: 0 };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: opts.port ?? 0,
    fetch(req) {
      const url = new URL(req.url);
      if (req.method !== "GET")
        return json({ error: "Method not allowed" }, 405);
      if (url.pathname === "/health") return json({ status: "ok" });
      if (req.headers.get("authorization") !== `Bearer ${token}`)
        return json({ error: "Unauthorized" }, 401);
      // The summary's optional operations reads: served empty, uncounted.
      if (url.pathname === "/sessions")
        return json({ sessions: [], total: 0, nextCursor: null });
      if (url.pathname === "/system-crons") return json({ systemCrons: [] });
      if (url.pathname === "/documents") {
        const kind = url.searchParams.get("kind");
        const account = url.searchParams.get("accountId");
        const documents = (dataset.documents ?? []).filter(
          (d) =>
            (!kind || d.kind === kind) &&
            (!account || !d.accountId || d.accountId === account),
        );
        return json({ documents, total: documents.length });
      }
      if (url.pathname === "/coverage-snapshots/latest")
        return json({ snapshots: [] });
      if (url.pathname === "/tasks" || url.pathname === "/prs") {
        const kind = url.pathname === "/tasks" ? "tasks" : "prs";
        counts[kind]++;
        counts.total++;
        queries.push(url.search.replace(/^\?/, ""));
        return listRoute(kind, dataset[kind] as unknown as Row[], url);
      }
      return json({ error: "Not found" }, 404);
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    token,
    dataset,
    requestCounts: () => ({ ...counts }),
    requestQueries: () => [...queries],
    resetRequestCounts: () => {
      queries.length = 0;
      counts.tasks = 0;
      counts.prs = 0;
      counts.total = 0;
    },
    stop: () => server.stop(true),
  };
}
