/**
 * plugins/shipwright/scripts/error-patrol/hold.ts
 *
 * The hold write: error-fix judges that this repo's code cannot fix an open
 * error (the account owner must act, or an outside service failed and our
 * handling is right) and records the finding as `tracking` with the reason, and
 * the agent and account when the error carries them. The scan keeps it held and
 * releases it (repo-filter.ts).
 *
 * - Only an `open` finding with no task is held; anything else is skipped, as
 *   is a reliability finding, which is never held.
 * - The store replaces `detail`, so the existing one is carried over.
 */

import { client, type StoreOpts } from "./quiet-close.ts";
import {
  HOLD_KINDS,
  type HoldKind,
  isObject,
  type PriorFinding,
  RELIABILITY_PREFIX,
} from "./repo-filter.ts";

export interface Hold {
  kind: HoldKind;
  /** Why this repo's code cannot fix it. */
  reason: string;
  /** Names the configuration error; the same for every account that hits it. */
  errorKey?: string;
  agent?: string;
  account?: string;
}

/** Issue id -> why it is held. */
export type HoldMap = Record<string, Hold>;

/** Validates the agent's holds file. */
export function parseHolds(raw: unknown): HoldMap {
  const isText = (v: unknown) => typeof v === "string" && v.trim() !== "";
  const ok =
    isObject(raw) &&
    Object.values(raw).every(
      (h) =>
        isObject(h) &&
        (HOLD_KINDS as readonly unknown[]).includes(h.kind) &&
        isText(h.reason) &&
        (h.kind !== "owner" || isText(h.errorKey)) &&
        [h.errorKey, h.agent, h.account].every(
          (v) => v === undefined || isText(v),
        ),
    );
  if (!ok)
    throw new Error(
      `holds file must be {"<issue id>": {"kind": "${HOLD_KINDS.join("|")}", "reason": "...", "errorKey": "... (required for owner)", "agent"?: "...", "account"?: "..."}}`,
    );
  return raw as HoldMap;
}

export interface HoldInput {
  cronId: string;
  repo: string;
  holds: HoldMap;
  dryRun?: boolean;
  now?: () => number;
}

export interface HoldSummary {
  held: string[];
  /** Dry run only: what would be held. */
  wouldHold: string[];
  /** Not an open finding without a task: left as it was. */
  skipped: string[];
}

export async function runHold(
  input: HoldInput,
  o: StoreOpts,
): Promise<HoldSummary> {
  const { cronId, repo, holds } = input;
  const store = client(o);
  const open = await store.list<PriorFinding>("findings", "/patrol-findings", {
    cronId,
    repo,
    status: "open",
    limit: "200",
  });
  const byId = new Map(open.map((f) => [f.fingerprint, f]));
  const heldAt = new Date((input.now ?? Date.now)()).toISOString();

  const summary: HoldSummary = { held: [], wouldHold: [], skipped: [] };
  const findings = [];
  for (const [id, h] of Object.entries(holds)) {
    const before = byId.get(id);
    if (!before || before.taskId || id.startsWith(RELIABILITY_PREFIX)) {
      summary.skipped.push(id);
      continue;
    }
    const { openedReason: _, ...detail } = before.detail ?? {};
    findings.push({
      fingerprint: id,
      status: "tracking",
      detail: {
        ...detail,
        heldReason: h.kind,
        heldBecause: h.reason,
        heldAt,
        ...(h.errorKey ? { errorKey: h.errorKey } : {}),
        ...(h.agent ? { agent: h.agent } : {}),
        ...(h.account ? { account: h.account } : {}),
      },
    });
  }

  const ids = findings.map((f) => f.fingerprint);
  if (input.dryRun) return { ...summary, wouldHold: ids };
  if (ids.length === 0) return summary;
  const res = await store.send("/patrol-findings/batch", {
    method: "POST",
    body: JSON.stringify({
      ...(o.accountId ? { accountId: o.accountId } : {}),
      cronId,
      repo,
      findings,
    }),
  });
  if (!res.ok)
    throw new Error(`POST /patrol-findings/batch failed: HTTP ${res.status}`);
  return { ...summary, held: ids };
}
