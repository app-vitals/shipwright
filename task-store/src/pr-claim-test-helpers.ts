/**
 * Test helpers that call PullRequestService.claim()/claimNext() as the
 * unrestricted system principal with positional arguments, so claim-focused
 * tests stay readable. Production code passes the caller's Principal.
 */

import { type Principal, SYSTEM_PRINCIPAL } from "./access-policy.ts";
import type { PrPhase } from "./index.ts";
import type { PullRequestServiceLike } from "./pull-request-service.ts";

export function claimPr(
  service: Pick<PullRequestServiceLike, "claim">,
  repo: string,
  prNumber: number,
  commitSha: string,
  claimedBy: string,
  phase: PrPhase | undefined,
  prCreatedAt: string | undefined,
  authorLogin: string | null | undefined,
  headRef: string | null | undefined,
  title: string | null | undefined,
  authorIsBot: boolean | undefined,
  hasAutomatedLabel: boolean | undefined,
  hasShipwrightLabel: boolean | undefined,
  accountId: string,
) {
  return service.claim(
    SYSTEM_PRINCIPAL,
    {
      repo,
      prNumber,
      commitSha,
      claimedBy,
      phase,
      prCreatedAt,
      authorLogin,
      headRef,
      title,
      authorIsBot,
      hasAutomatedLabel,
      hasShipwrightLabel,
    },
    () => accountId,
  );
}

/** claimNext() as `agentId`, optionally restricted to `repos` and `accountScope`. */
export function claimNextPr(
  service: Pick<PullRequestServiceLike, "claimNext">,
  agentId: string,
  maxConcurrent: number,
  repos?: string[],
  accountScope: string | null = null,
) {
  const principal: Principal =
    repos === undefined
      ? { ...SYSTEM_PRINCIPAL, accountId: accountScope }
      : { agentId, repos, accountId: accountScope };
  return service.claimNext(principal, { agentId, maxConcurrent });
}
