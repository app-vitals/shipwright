/**
 * task-store/src/document-derived.ts
 * Read-time derivation of a PlanDocument's PR status and planned-ness.
 *
 * Nothing about a document's lifecycle is stored (the old `state` /
 * `plannedAt` columns were dropped in session-documents-simplify-2.3), so
 * responses carry two derived fields:
 *
 *   - `prState`: the document's `prUrl` parsed to (repo, prNumber) and joined
 *     to the task store's own PullRequest row (same account). null when there
 *     is no prUrl, it is not a GitHub PR URL, or no PullRequest record exists.
 *     Pure DB join — never a GitHub call.
 *   - `planned` (specs only, null for plans): true when a Task row's
 *     `specDocumentId` is the spec's id.
 *
 * Sessions whose tasks predate `specDocumentId` show unplanned specs; that is
 * accepted (no backfill).
 */

import type { PlanDocument, PrismaClient } from "./index.ts";
import { type SessionOwner, withSessionPrincipals } from "./session-owner.ts";

export type DocumentPrState = "open" | "merged" | "closed";

export interface DerivedDocumentFields {
  prState: DocumentPrState | null;
  /** Specs only; null for plans. */
  planned: boolean | null;
}

// ACM-5.2: ownerId/ownerType are not columns; they come from the document's session.
export type PlanDocumentView = PlanDocument &
  DerivedDocumentFields &
  Pick<SessionOwner, "ownerId" | "ownerType">;

const PR_URL = /^\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/;

/** Parse a GitHub PR URL to (repo, prNumber); null for anything else. */
export function parseGithubPrUrl(
  prUrl: string | null | undefined,
): { repo: string; prNumber: number } | null {
  if (!prUrl) return null;
  let url: URL;
  try {
    url = new URL(prUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname !== "github.com" && url.hostname !== "www.github.com") {
    return null;
  }
  const m = PR_URL.exec(url.pathname);
  if (!m) return null;
  const prNumber = Number(m[3]);
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) return null;
  return { repo: `${m[1]}/${m[2]}`, prNumber };
}

/** PullRequest.state (or no record) -> the document-facing prState. */
export function toDocumentPrState(
  state: DocumentPrState | null | undefined,
): DocumentPrState | null {
  return state ?? null;
}

type DerivePrisma = Pick<PrismaClient, "pullRequest" | "task" | "session">;

/**
 * Derive prState/planned for a batch of documents with two queries total.
 * Returns a map keyed by document id.
 */
export async function deriveDocumentFields(
  prisma: DerivePrisma,
  docs: Pick<PlanDocument, "id" | "accountId" | "kind" | "prUrl">[],
): Promise<Map<string, DerivedDocumentFields>> {
  const out = new Map<string, DerivedDocumentFields>();
  if (docs.length === 0) return out;

  const parsed = new Map<string, { repo: string; prNumber: number }>();
  for (const d of docs) {
    const p = parseGithubPrUrl(d.prUrl);
    if (p) parsed.set(d.id, p);
  }

  const prKey = (accountId: string, repo: string, n: number) =>
    `${accountId}\u0000${repo}\u0000${n}`;
  const prStates = new Map<string, DocumentPrState>();
  if (parsed.size > 0) {
    const accountIds = [...new Set(docs.map((d) => d.accountId))];
    const repos = [...new Set([...parsed.values()].map((p) => p.repo))];
    const numbers = [...new Set([...parsed.values()].map((p) => p.prNumber))];
    const rows = await prisma.pullRequest.findMany({
      where: {
        accountId: { in: accountIds },
        repo: { in: repos },
        prNumber: { in: numbers },
      },
      select: { accountId: true, repo: true, prNumber: true, state: true },
    });
    for (const r of rows) {
      prStates.set(prKey(r.accountId, r.repo, r.prNumber), r.state);
    }
  }

  const specIds = docs.filter((d) => d.kind === "spec").map((d) => d.id);
  const plannedIds = new Set<string>();
  if (specIds.length > 0) {
    const rows = await prisma.task.findMany({
      where: { specDocumentId: { in: specIds } },
      select: { specDocumentId: true },
      distinct: ["specDocumentId"],
    });
    for (const r of rows) {
      if (r.specDocumentId) plannedIds.add(r.specDocumentId);
    }
  }

  for (const d of docs) {
    const p = parsed.get(d.id);
    out.set(d.id, {
      prState: p
        ? toDocumentPrState(
            prStates.get(prKey(d.accountId, p.repo, p.prNumber)),
          )
        : null,
      planned: d.kind === "spec" ? plannedIds.has(d.id) : null,
    });
  }
  return out;
}

/** Attach prState/planned to each document, preserving order. */
export async function withDerivedFields(
  prisma: DerivePrisma,
  docs: PlanDocument[],
): Promise<PlanDocumentView[]> {
  const derived = await deriveDocumentFields(prisma, docs);
  // ACM-8.6: ownerId/ownerType come from the document's session.
  const withPrincipals = await withSessionPrincipals(prisma, docs);
  return withPrincipals.map((d) => ({
    ...d,
    ...(derived.get(d.id) as DerivedDocumentFields),
  }));
}
