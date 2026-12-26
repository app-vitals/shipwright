/**
 * tools/chat/chat-context.ts
 * The process-wide admin chat client, built from the chat config (see
 * config.ts loadChatConfig and loadChatMaxWaitSeconds). Shared per admin
 * URL + key + maximum wait so its concurrency slots hold across requests.
 */

import type { UpstreamEndpoint } from "../../config.ts";
import {
  ChatClient,
  type ChatClientConfig,
} from "../../upstream/chat-client.ts";

const clients = new Map<string, ChatClient>();

export interface ChatClientOptions {
  /** Longest reply wait in seconds (SHIPWRIGHT_MCP_SERVER_CHAT_MAX_WAIT_SECONDS). */
  maxWaitSeconds?: number;
}

/**
 * The chat client for this endpoint, or undefined when chat is not configured.
 * `create` builds a client on a cache miss (a test seam for a fake fetch,
 * clock and sleep); it defaults to the real ChatClient.
 */
export function chatClientFor(
  endpoint: UpstreamEndpoint | undefined,
  options: ChatClientOptions = {},
  create: (config: ChatClientConfig) => ChatClient = (config) =>
    new ChatClient(config),
): ChatClient | undefined {
  if (!endpoint) return undefined;
  const key = `${endpoint.baseUrl}\0${endpoint.token}\0${options.maxWaitSeconds ?? ""}`;
  let client = clients.get(key);
  if (!client) {
    client = create({
      baseUrl: endpoint.baseUrl,
      key: endpoint.token,
      ...(options.maxWaitSeconds !== undefined
        ? { maxWaitSeconds: options.maxWaitSeconds }
        : {}),
    });
    clients.set(key, client);
  }
  return client;
}
