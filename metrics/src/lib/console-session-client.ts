/**
 * metrics/src/lib/console-session-client.ts
 * HTTP ConsoleSessionClient: GET {baseUrl}/admin/session.json with the
 * caller's admin_session cookie. No caching.
 */

import type {
  ConsoleSessionClient,
  ConsoleSessionStatus,
} from "./console-session.ts";
import { SESSION_COOKIE } from "./session-middleware.ts";

/** Minimal `fetch` shape, injectable for tests. */
type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<{ status: number }>;

export class HttpConsoleSessionClient implements ConsoleSessionClient {
  private readonly url: string;

  constructor(
    baseUrl: string,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly timeoutMs = 5000,
  ) {
    this.url = `${baseUrl.replace(/\/+$/, "")}/admin/session.json`;
  }

  async check(token: string): Promise<ConsoleSessionStatus> {
    try {
      const { status } = await this.fetchImpl(this.url, {
        headers: {
          cookie: `${SESSION_COOKIE}=${token}`,
          accept: "application/json",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (status === 200) return "live";
      if (status === 401 || status === 403 || (status >= 300 && status < 400)) {
        return "refused";
      }
      console.warn(`[console-session] console answered ${status}`);
    } catch (err) {
      // Name only: an error message is free text and must not carry the token.
      const name = err instanceof Error ? err.name : "unknown";
      console.warn(`[console-session] console request failed: ${name}`);
    }
    return "unavailable";
  }
}
