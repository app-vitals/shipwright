/**
 * http-server.ts
 * Boots the MCP server's Hono app on a real socket (Bun.serve) with an idle
 * timeout above the longest chat wait. The stateless Streamable HTTP
 * transport sends nothing until a tool finishes, so Bun's default idle
 * timeout (about 10 s) would cut a chat_send or chat_wait that is waiting
 * for a reply. Used by main.ts and by the real-boot smoke test.
 */

import { idleTimeoutSeconds } from "./config.ts";

export interface StartHttpServerOptions {
  fetch: (request: Request) => Response | Promise<Response>;
  /** 0 picks a free port. */
  port: number;
  /** The chat client's maximum wait; the idle timeout is set above it. */
  maxWaitSeconds: number;
}

export function startHttpServer(
  options: StartHttpServerOptions,
): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    port: options.port,
    fetch: options.fetch,
    idleTimeout: idleTimeoutSeconds(options.maxWaitSeconds),
  });
}
