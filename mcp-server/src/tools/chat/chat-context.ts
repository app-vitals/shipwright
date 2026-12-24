/**
 * tools/chat/chat-context.ts
 * The process-wide admin chat client, built from the chat config (see
 * config.ts loadChatConfig). Shared per admin URL + key so its concurrency
 * slots hold across requests.
 */

import type { UpstreamEndpoint } from "../../config.ts";
import { ChatClient } from "../../upstream/chat-client.ts";

const clients = new Map<string, ChatClient>();

/** The chat client for this endpoint, or undefined when chat is not configured. */
export function chatClientFor(
  endpoint: UpstreamEndpoint | undefined,
): ChatClient | undefined {
  if (!endpoint) return undefined;
  const key = `${endpoint.baseUrl}\0${endpoint.token}`;
  let client = clients.get(key);
  if (!client) {
    client = new ChatClient({ baseUrl: endpoint.baseUrl, key: endpoint.token });
    clients.set(key, client);
  }
  return client;
}
