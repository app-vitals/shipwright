/**
 * tools/common-inputs.ts
 * Input handling shared by tools: composable Zod fragments (spread into a
 * tool's `z.object`), account resolution, period resolution and a guard that
 * rejects common filters a tool cannot honour.
 */

import { z } from "zod";
import { ToolInputError } from "./errors.ts";
import type { ToolContext } from "./registry.ts";

export const PERIODS = ["today", "7d", "30d", "90d"] as const;
export type Period = (typeof PERIODS)[number];

export const DEFAULT_LIMIT = 25;
export const MAX_LIMIT = 100;
/** How long a fetched account list is reused. */
export const ACCOUNT_CACHE_TTL_MS = 5 * 60_000;
/** The reporting time zone the metrics routes use for day boundaries. */
export const REPORTING_TZ = "America/Los_Angeles";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

// ─── Schema fragments ─────────────────────────────────────────────────────────

export const accountInput = {
  account: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Account id or exact account name (case-insensitive). Omit for every account you may see.",
    ),
};

export const repoInput = {
  repo: z
    .array(z.string().regex(/^[^/\s]+\/[^/\s]+$/, "must be org/repo"))
    .min(1)
    .optional()
    .describe("One or more repositories as org/repo."),
};

export const ownerInput = {
  owner: z
    .string()
    .min(1)
    .optional()
    .describe("An owner's email address, or `me` for the signed-in user."),
};

export const periodInput = {
  period: z
    .enum(PERIODS)
    .optional()
    .describe(
      "Preset window ending today: today, 7d, 30d or 90d. Mutually exclusive with from/to.",
    ),
  from: z
    .string()
    .regex(DATE, "must be YYYY-MM-DD")
    .optional()
    .describe("Start date (YYYY-MM-DD, reporting time zone). Use with `to`."),
  to: z
    .string()
    .regex(DATE, "must be YYYY-MM-DD")
    .optional()
    .describe("End date (YYYY-MM-DD, reporting time zone). Use with `from`."),
};

export const limitInput = {
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_LIMIT)
    .default(DEFAULT_LIMIT)
    .describe(`Page size (default ${DEFAULT_LIMIT}, at most ${MAX_LIMIT}).`),
};

export const cursorInput = {
  cursor: z
    .string()
    .min(1)
    .optional()
    .describe("Opaque cursor from a previous result's nextCursor."),
};

// ─── Unsupported filters ──────────────────────────────────────────────────────

const FILTER_KEYS = {
  account: ["account"],
  repo: ["repo"],
  owner: ["owner"],
  period: ["period", "from", "to"],
  limit: ["limit"],
  cursor: ["cursor"],
} as const;

export type CommonFilter = keyof typeof FILTER_KEYS;

/**
 * Throw when the caller supplied a common filter the tool does not support.
 * A tool lists the filters it honours; anything else that is set is an error,
 * never ignored.
 */
export function rejectUnsupported(
  toolName: string,
  args: Record<string, unknown>,
  supported: readonly CommonFilter[],
): void {
  const bad: string[] = [];
  for (const [filter, keys] of Object.entries(FILTER_KEYS)) {
    if (supported.includes(filter as CommonFilter)) continue;
    for (const k of keys) if (args[k] !== undefined) bad.push(k);
  }
  if (bad.length > 0) {
    const ok = supported.length ? supported.join(", ") : "none";
    throw new ToolInputError(
      `${toolName} does not support the ${bad.join(", ")} filter. Filters it supports: ${ok}. Remove ${bad.length > 1 ? "them" : "it"} rather than expecting it to be applied.`,
    );
  }
}

// ─── Account resolution ───────────────────────────────────────────────────────

export interface Account {
  id: string;
  name: string;
}

interface CacheEntry {
  at: number;
  accounts: Account[];
}

// Keyed per metrics reader. contextFromEnv shares one reader per process, so
// the cache holds across tool calls; test doubles each get their own.
const accountCache = new WeakMap<object, CacheEntry>();

export async function listAccounts(ctx: ToolContext): Promise<Account[]> {
  const now = ctx.now().getTime();
  const hit = accountCache.get(ctx.metrics);
  if (hit && now - hit.at >= 0 && now - hit.at < ACCOUNT_CACHE_TTL_MS) {
    return hit.accounts;
  }
  const body = (await ctx.metrics.get("/metrics/accounts")) as {
    accounts?: { id?: unknown; name?: unknown }[];
  } | null;
  const accounts = (body?.accounts ?? [])
    .filter((a) => typeof a.id === "string" && typeof a.name === "string")
    .map((a) => ({ id: a.id as string, name: a.name as string }));
  accountCache.set(ctx.metrics, { at: now, accounts });
  return accounts;
}

function nameList(accounts: Account[]): string {
  return accounts.length
    ? accounts.map((a) => `"${a.name}"`).join(", ")
    : "(none visible to you)";
}

/**
 * Resolve an account id or case-insensitive exact name to `{id, name}`.
 * Unknown or ambiguous values throw an error listing the valid names. Returns
 * undefined when no account was given. Callers resolve before any data request.
 */
export async function resolveAccount(
  ctx: ToolContext,
  value: string | undefined,
): Promise<Account | undefined> {
  if (value === undefined) return undefined;
  const accounts = await listAccounts(ctx);
  const byId = accounts.find((a) => a.id === value);
  if (byId) return byId;
  const lower = value.toLowerCase();
  const matches = accounts.filter((a) => a.name.toLowerCase() === lower);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new ToolInputError(
      `Account name "${value}" is ambiguous (${matches.length} accounts share it). Use the account id instead: ${matches.map((a) => `${a.id} ("${a.name}")`).join(", ")}.`,
    );
  }
  throw new ToolInputError(
    `Unknown account "${value}". Valid account names: ${nameList(accounts)}.`,
  );
}

// ─── Owner resolution ─────────────────────────────────────────────────────────

/**
 * Resolve the `owner` input to the email the task store filters on. `me` is the
 * signed-in user's email; the service identity has none, so `me` is an error
 * that says to pass an email.
 */
export function resolveOwner(
  ctx: ToolContext,
  owner: string | undefined,
): string | undefined {
  if (owner === undefined) return undefined;
  if (owner.toLowerCase() !== "me") return owner;
  if (ctx.identity?.kind === "user") return ctx.identity.email;
  throw new ToolInputError(
    'owner "me" needs a signed-in user, and this connection uses the service token, which has no email. Pass the owner\'s email address instead.',
  );
}

/**
 * Note for a response whose `ownerLookup` is `"unavailable"`: the task store
 * could not resolve the owner, so the empty result is not a real answer.
 * `what` names the rows the owner filter matched nothing of (e.g. "tasks").
 */
export function ownerNote(owner: string, what = "tasks"): string {
  return `The task store could not resolve owner "${owner}", so no ${what} matched the owner filter. This does not mean that owner has no ${what}.`;
}

// ─── Period resolution ────────────────────────────────────────────────────────

export interface ResolvedPeriod {
  /** Inclusive first day, YYYY-MM-DD in the reporting time zone. */
  from: string;
  /** Inclusive last day, YYYY-MM-DD in the reporting time zone. */
  to: string;
  /** The preset used, or null for a custom from/to. */
  period: Period | null;
}

function reportingDate(d: Date): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: REPORTING_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

/**
 * The UTC instant (ISO string) of midnight at the start of a YYYY-MM-DD day in
 * the reporting time zone. Routes that read a bare date as UTC midnight need
 * this instead, or the window shifts by the zone offset.
 */
export function reportingMidnightUtc(date: string): string {
  for (const offset of ["-08:00", "-07:00"]) {
    const candidate = new Date(`${date}T00:00:00${offset}`);
    if (reportingDate(candidate) !== date) continue;
    const hour = new Intl.DateTimeFormat("en-US", {
      timeZone: REPORTING_TZ,
      hour: "2-digit",
      hourCycle: "h23",
    }).format(candidate);
    if (hour === "00") return candidate.toISOString();
  }
  return new Date(`${date}T08:00:00.000Z`).toISOString();
}

function minusDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

function validDate(s: string): boolean {
  const d = new Date(`${s}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

const DAYS_BACK: Record<Period, number> = {
  today: 0,
  "7d": 6,
  "30d": 29,
  "90d": 89,
};

/**
 * Resolve `period` or `from`/`to` to concrete dates in the reporting time
 * zone, using the metrics routes' semantics: presets are inclusive of today;
 * a custom range needs both ends, `from` before `to`, and `to` not in the
 * future. `allowOneDay` also accepts `from` equal to `to`; set it only for a
 * tool whose route does. With neither given the window is `today`, as the
 * metrics routes do.
 */
export function resolvePeriod(
  input: { period?: Period; from?: string; to?: string },
  now: Date,
  { allowOneDay = false }: { allowOneDay?: boolean } = {},
): ResolvedPeriod {
  const { period, from, to } = input;
  const today = reportingDate(now);
  if (period !== undefined && (from !== undefined || to !== undefined)) {
    throw new ToolInputError("Use either `period` or `from`/`to`, not both.");
  }
  if (period !== undefined) {
    return { from: minusDays(today, DAYS_BACK[period]), to: today, period };
  }
  if (from === undefined && to === undefined) {
    return { from: today, to: today, period: "today" };
  }
  if (from === undefined || to === undefined) {
    throw new ToolInputError("`from` and `to` must be given together.");
  }
  if (!validDate(from) || !validDate(to)) {
    throw new ToolInputError("`from` and `to` must be real YYYY-MM-DD dates.");
  }
  if (allowOneDay ? from > to : from >= to) {
    throw new ToolInputError(
      allowOneDay
        ? "`from` must not be after `to`."
        : "`from` must be before `to`.",
    );
  }
  if (to > today) {
    throw new ToolInputError(
      `\`to\` cannot be in the future (today is ${today} in ${REPORTING_TZ}).`,
    );
  }
  return { from, to, period: null };
}

/**
 * The metrics-route query for a resolved period: `preset` for a preset
 * (including the default `today`, whose from == to most routes would reject as
 * a custom range), `from`/`to` only for a custom range.
 */
export function periodQuery(
  p: ResolvedPeriod,
): { preset: Period } | { from: string; to: string } {
  return p.period !== null ? { preset: p.period } : { from: p.from, to: p.to };
}

// ─── Filters echo ─────────────────────────────────────────────────────────────

export interface AppliedFilters {
  account?: Account;
  period?: ResolvedPeriod;
  repo?: readonly string[];
  owner?: string;
  limit?: number;
  cursor?: string;
}

/** Build the envelope `filters` object: only filters actually applied. */
export function buildFilters(applied: AppliedFilters): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (applied.account) {
    out.account = { id: applied.account.id, name: applied.account.name };
  }
  if (applied.period) {
    out.period = applied.period.period;
    out.from = applied.period.from;
    out.to = applied.period.to;
    out.timeZone = REPORTING_TZ;
  }
  if (applied.repo?.length) out.repo = [...applied.repo];
  if (applied.owner !== undefined) out.owner = applied.owner;
  if (applied.limit !== undefined) out.limit = applied.limit;
  if (applied.cursor !== undefined) out.cursor = applied.cursor;
  return out;
}
