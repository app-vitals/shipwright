/**
 * plugins/shipwright/scripts/review-visibility.ts
 *
 * Decides which sibling repos a review may use and how it may describe them.
 *
 * Fail-safe defaults:
 *   - a sibling is private unless confirmed PUBLIC (failed lookup => private)
 *   - the PR repo is public unless confirmed PRIVATE/INTERNAL (failed => public)
 *   - a failed isCrossRepository lookup counts as a fork
 *
 * The task store's PR `origin` field is deliberately NOT consulted.
 *
 * Standalone by design: no @app-vitals/agent-lib import, so the plugin stays
 * installable from the plugin cache.
 */

import { spawnSync } from "node:child_process";

export type Visibility = "public" | "private";

/** Rollout mode from SHIPWRIGHT_REVIEW_SIBLINGS. */
export type SiblingMode = "off" | "report" | "report-private" | "enforce";

/** Unset or unknown means `report`. */
export function parseSiblingMode(raw: string | null | undefined): SiblingMode {
  const v = raw?.trim().toLowerCase();
  return v === "off" || v === "report-private" || v === "enforce"
    ? v
    : "report";
}

export interface SiblingAccess {
  repo: string;
  /** Never "public" unless the sibling was confirmed PUBLIC. */
  visibility: Visibility;
  /** The review may read this sibling. */
  allowed: boolean;
  /** The review may name/cite this sibling in its output. */
  mayCite: boolean;
  /** Allowed, but only describable in general terms (private sibling, public PR). */
  generalTermsOnly: boolean;
}

/** Injected GitHub lookups. Return undefined/null (or throw) on failure. */
export interface RepoLookup {
  /** Raw GitHub visibility (PUBLIC | PRIVATE | INTERNAL) for "org/repo". */
  repoVisibility(repo: string): Promise<string | null | undefined>;
  /** The PR's `isCrossRepository` (true => fork). */
  isCrossRepository(
    repo: string,
    prNumber: number,
  ): Promise<boolean | null | undefined>;
}

/** Parse `gh ... --jq .isCrossRepository` output; anything else is unknown. */
export function parseCrossRepository(out: string): boolean | undefined {
  return out === "true" ? true : out === "false" ? false : undefined;
}

const norm = (raw: string | null | undefined) => raw?.trim().toUpperCase();

/** PR repo: private only when confirmed PRIVATE or INTERNAL. */
export function classifyPrRepo(raw: string | null | undefined): Visibility {
  const v = norm(raw);
  return v === "PRIVATE" || v === "INTERNAL" ? "private" : "public";
}

/** Sibling: public only when confirmed PUBLIC. */
export function classifySibling(raw: string | null | undefined): Visibility {
  return norm(raw) === "PUBLIC" ? "public" : "private";
}

async function safe<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch {
    return undefined;
  }
}

export interface DecideInput {
  prRepo: string;
  prNumber: number;
  siblings: string[];
  /** Rollout mode; unset means `report`. */
  mode?: SiblingMode;
}

export async function decideSiblingAccess(
  input: DecideInput,
  lookup: RepoLookup,
): Promise<SiblingAccess[]> {
  const prVisibility = classifyPrRepo(
    await safe(() => lookup.repoVisibility(input.prRepo)),
  );
  const mode = input.mode ?? "report";
  const crossRaw = await safe(() =>
    lookup.isCrossRepository(input.prRepo, input.prNumber),
  );
  const isFork = typeof crossRaw === "boolean" ? crossRaw : true;

  return Promise.all(
    input.siblings.map(async (repo): Promise<SiblingAccess> => {
      const visibility = classifySibling(
        await safe(() => lookup.repoVisibility(repo)),
      );
      if (mode === "off") {
        return {
          repo,
          visibility,
          allowed: false,
          mayCite: false,
          generalTermsOnly: false,
        };
      }
      if (prVisibility === "private" || visibility === "public") {
        return {
          repo,
          visibility,
          allowed: true,
          mayCite: true,
          generalTermsOnly: false,
        };
      }
      // `report` never offers a private sibling to a public PR, fork or not.
      if (isFork || mode === "report") {
        return {
          repo,
          visibility,
          allowed: false,
          mayCite: false,
          generalTermsOnly: false,
        };
      }
      return {
        repo,
        visibility,
        allowed: true,
        mayCite: false,
        generalTermsOnly: true,
      };
    }),
  );
}

function gh(args: string[]): string {
  const r = spawnSync("gh", args, { encoding: "utf8", timeout: 15_000 });
  if (r.status !== 0) {
    throw new Error(
      `gh ${args.join(" ")} failed: ${r.stderr || r.error?.message}`,
    );
  }
  return r.stdout.trim();
}

/** Production lookups backed by `gh`. */
export const ghLookup: RepoLookup = {
  async repoVisibility(repo) {
    return gh([
      "repo",
      "view",
      repo,
      "--json",
      "visibility",
      "--jq",
      ".visibility",
    ]);
  },
  async isCrossRepository(repo, prNumber) {
    const out = gh([
      "pr",
      "view",
      String(prNumber),
      "--repo",
      repo,
      "--json",
      "isCrossRepository",
      "--jq",
      ".isCrossRepository",
    ]);
    return parseCrossRepository(out);
  },
};
