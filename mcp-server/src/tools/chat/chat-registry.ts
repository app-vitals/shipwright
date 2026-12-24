/**
 * tools/chat/chat-registry.ts
 * The hand-written list of chat tools, kept apart from the read-only
 * registry (tools/registry.ts). They are served only when chat is configured
 * (SHIPWRIGHT_MCP_SERVER_ADMIN_URL and SHIPWRIGHT_MCP_SERVER_CHAT_KEY) and
 * only to a signed-in person. Chat tool modules are added here by later tasks.
 */

import type { ChatToolModule } from "./chat-tool-module.ts";

export const chatRegistry: readonly ChatToolModule[] = [];
