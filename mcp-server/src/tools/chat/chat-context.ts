/**
 * tools/chat/chat-context.ts
 * The process-wide admin chat client, built from the chat config (see
 * config.ts loadChatConfig, loadChatMaxWaitSeconds and loadChatMaxFileBytes).
 * Shared per admin URL + key + maximums so its concurrency slots hold across
 * requests.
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
  /** Largest inline file in bytes (SHIPWRIGHT_MCP_SERVER_CHAT_MAX_FILE_BYTES). */
  maxFileBytes?: number;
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
  const key = [
    endpoint.baseUrl,
    endpoint.token,
    options.maxWaitSeconds ?? "",
    options.maxFileBytes ?? "",
  ].join("\0");
  let client = clients.get(key);
  if (!client) {
    client = create({
      baseUrl: endpoint.baseUrl,
      key: endpoint.token,
      ...(options.maxWaitSeconds !== undefined
        ? { maxWaitSeconds: options.maxWaitSeconds }
        : {}),
      ...(options.maxFileBytes !== undefined
        ? { maxFileBytes: options.maxFileBytes }
        : {}),
    });
    clients.set(key, client);
  }
  return client;
}
