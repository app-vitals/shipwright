/**
 * plugins/shipwright/scripts/account-id.ts
 *
 * Shared account resolution for scripts that WRITE to the task store.
 *
 * - Agent token (SHIPWRIGHT_AGENT_ID set, non-blank; see
 *   references/claimed-by.md): the server pins the account to the token's
 *   agent and ignores any client value, so no account is resolved or sent and
 *   the request stays byte-for-byte what it was before.
 * - Admin token: the account comes from the script's flag (e.g.
 *   `--account-id`), else SHIPWRIGHT_ACCOUNT_ID (trimmed; blank = unset). With
 *   neither, resolution throws instead of falling back to the `default`
 *   account.
 */

export type AccountEnv = Record<string, string | undefined>;

/** True when SHIPWRIGHT_AGENT_ID is set and non-blank (an agent token). */
export function isAgentToken(env: AccountEnv = process.env): boolean {
  return (env.SHIPWRIGHT_AGENT_ID ?? "").trim() !== "";
}

/**
 * The account to name on a write, or `undefined` for an agent token (send
 * nothing). Throws for an admin token with no account configured.
 *
 * @param flag     value of the script's account flag, if it has one
 * @param flagName the flag's name, mentioned in the error (e.g. `--account-id`)
 */
export function resolveAccountId(
  opts: { flag?: string; flagName?: string; env?: AccountEnv } = {},
): string | undefined {
  const env = opts.env ?? process.env;
  if (isAgentToken(env)) return undefined;
  const fromFlag = (opts.flag ?? "").trim();
  if (fromFlag) return fromFlag;
  const fromEnv = (env.SHIPWRIGHT_ACCOUNT_ID ?? "").trim();
  if (fromEnv) return fromEnv;
  const via = opts.flagName
    ? `SHIPWRIGHT_ACCOUNT_ID or ${opts.flagName}`
    : "SHIPWRIGHT_ACCOUNT_ID";
  throw new Error(
    `no account configured for an admin-token write: set ${via} (agent tokens, which set SHIPWRIGHT_AGENT_ID, need neither)`,
  );
}
