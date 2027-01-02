/**
 * metrics/src/lib/console-session.ts
 * The seam for asking the console (admin service) whether a session is still
 * live. The metrics service holds no session store of its own. The HTTP
 * implementation is in console-session-client.ts.
 */

/**
 * `live` — the console accepts the session.
 * `refused` — the console does not accept it; sign in again.
 * `unavailable` — the console could not answer.
 */
export type ConsoleSessionStatus = "live" | "refused" | "unavailable";

export interface ConsoleSessionClient {
  /** Never throws. */
  check(token: string): Promise<ConsoleSessionStatus>;
}

/** Default when no console is wired in: nothing can be confirmed. */
export const unconfiguredConsoleSessions: ConsoleSessionClient = {
  check: async () => "unavailable",
};
