/**
 * upstream/chat-client.ts
 * The MCP server's only write-capable upstream client: the admin chat API
 * (`/chat-api/*` on the admin service, called with a chat-scoped admin key on
 * behalf of a named person).
 *
 * It exposes named methods only — no generic request, get or post — and every
 * request is checked against CHAT_API_ROUTES (method + path) and the
 * configured admin origin before it is sent. Path ids are encoded as one
 * segment each; empty and dot ids are refused. Redirects are never followed,
 * so nothing is sent to any other host. Timeout, concurrency, error mapping
 * and failure logging come from the shared helper in upstream-request.ts.
 *
 * Kept separate from the GET-only readers (upstream-reader.ts) and reachable
 * only from chat tools (tools/chat/), never from the read tool context.
 */

import {
  buildUpstreamUrl,
  createSlots,
  type QueryValue,
  type Slots,
  sendUpstreamRequest,
  UpstreamError,
  type UpstreamFailureLog,
  upstreamLimits,
} from "./upstream-request.ts";

/** The person a chat request acts for; the admin resolves their role itself. */
export interface ChatPerson {
  email: string;
  name?: string;
}

export interface ChatClientConfig {
  /** Admin service base URL (the chat API lives under /chat-api). */
  baseUrl: string;
  /** Chat-scoped admin API key. */
  key: string;
  fetchImpl?: typeof fetch;
  logFailure?: (entry: UpstreamFailureLog) => void;
  timeoutMs?: number;
  maxInFlight?: number;
}

type ChatMethod = "GET" | "POST" | "PATCH";

/** Every method + path the chat client may send. There is no delete. */
export const CHAT_API_ROUTES = [
  { method: "GET", path: "/chat-api/agents" },
  { method: "GET", path: "/chat-api/agents/{agentId}/threads" },
  { method: "POST", path: "/chat-api/agents/{agentId}/threads" },
  { method: "GET", path: "/chat-api/agents/{agentId}/threads/{threadId}" },
  { method: "PATCH", path: "/chat-api/agents/{agentId}/threads/{threadId}" },
  {
    method: "POST",
    path: "/chat-api/agents/{agentId}/threads/{threadId}/messages",
  },
  {
    method: "GET",
    path: "/chat-api/agents/{agentId}/threads/{threadId}/messages/{messageId}",
  },
  {
    method: "POST",
    path: "/chat-api/agents/{agentId}/threads/{threadId}/messages/{messageId}/cancel",
  },
  {
    method: "GET",
    path: "/chat-api/agents/{agentId}/threads/{threadId}/messages/{messageId}/attachment",
  },
] as const satisfies readonly { method: ChatMethod; path: string }[];

type ChatRoute = (typeof CHAT_API_ROUTES)[number];

const isParam = (segment: string): boolean => /^\{\w+\}$/.test(segment);
const isDotOrEmpty = (segment: string): boolean =>
  segment === "" || segment === "." || segment === "..";

/** True when `method` + `pathname` (relative to the admin base) is allow-listed. */
export function isAllowedChatRequest(
  method: string,
  pathname: string,
): boolean {
  const actual = pathname.split("/");
  return CHAT_API_ROUTES.some((route) => {
    if (route.method !== method) return false;
    const expected = route.path.split("/");
    if (expected.length !== actual.length) return false;
    return expected.every((segment, i) => {
      const got = actual[i] as string;
      return isParam(segment) ? !isDotOrEmpty(got) : segment === got;
    });
  });
}

const REFUSED = "admin-chat request refused: not an allowed chat API call";

export interface ChatThreadListQuery {
  q?: string;
  activitySince?: string;
  cursor?: string;
  limit?: number;
}

export interface ChatThreadPageQuery {
  cursor?: string;
  limit?: number;
}

/** An inline file sent with a message (name plus text or base64 content). */
export interface ChatInlineFile {
  name: string;
  text?: string;
  base64?: string;
}

export interface ChatStartBody {
  title: string;
  text?: string;
  clientRequestId?: string;
  file?: ChatInlineFile;
}

export interface ChatSendBody {
  text?: string;
  clientRequestId?: string;
  file?: ChatInlineFile;
}

export interface ChatAttachment {
  filename?: string;
  bytes: Uint8Array;
}

interface CallOptions<T> {
  query?: Record<string, QueryValue>;
  body?: unknown;
  parse?: (response: Response) => Promise<T>;
}

function filenameOf(response: Response): string | undefined {
  const header = response.headers.get("content-disposition") ?? "";
  const m = header.match(/filename="([^"]*)"/);
  return m?.[1] || undefined;
}

export class ChatClient {
  readonly #config: ChatClientConfig;
  readonly #base: URL;
  readonly #basePath: string;
  readonly #timeoutMs: number;
  readonly #slots: Slots;

  constructor(config: ChatClientConfig) {
    this.#config = config;
    this.#base = new URL(config.baseUrl);
    this.#basePath = this.#base.pathname.replace(/\/+$/, "");
    const limits = upstreamLimits(config);
    this.#timeoutMs = limits.timeoutMs;
    this.#slots = createSlots(limits.maxInFlight);
  }

  /** Agents the person may chat with. */
  listAgents(person: ChatPerson): Promise<unknown> {
    return this.#call(person, CHAT_API_ROUTES[0], {});
  }

  /** An agent's threads (activity order, title search, paging). */
  listThreads(
    person: ChatPerson,
    agentId: string,
    query: ChatThreadListQuery = {},
  ): Promise<unknown> {
    return this.#call(
      person,
      CHAT_API_ROUTES[1],
      { agentId },
      { query: { ...query } },
    );
  }

  /** Start a thread with its first message. */
  startThread(
    person: ChatPerson,
    agentId: string,
    body: ChatStartBody,
  ): Promise<unknown> {
    return this.#call(person, CHAT_API_ROUTES[2], { agentId }, { body });
  }

  /** A thread with a page of messages (newest first). */
  getThread(
    person: ChatPerson,
    agentId: string,
    threadId: string,
    query: ChatThreadPageQuery = {},
  ): Promise<unknown> {
    return this.#call(
      person,
      CHAT_API_ROUTES[3],
      { agentId, threadId },
      { query: { ...query } },
    );
  }

  /** Change a thread's title. */
  renameThread(
    person: ChatPerson,
    agentId: string,
    threadId: string,
    title: string,
  ): Promise<unknown> {
    return this.#call(
      person,
      CHAT_API_ROUTES[4],
      { agentId, threadId },
      { body: { title } },
    );
  }

  /** Send a message into an existing thread. */
  send(
    person: ChatPerson,
    agentId: string,
    threadId: string,
    body: ChatSendBody,
  ): Promise<unknown> {
    return this.#call(
      person,
      CHAT_API_ROUTES[5],
      { agentId, threadId },
      { body },
    );
  }

  /** One message's state. */
  getMessage(
    person: ChatPerson,
    agentId: string,
    threadId: string,
    messageId: string,
  ): Promise<unknown> {
    return this.#call(person, CHAT_API_ROUTES[6], {
      agentId,
      threadId,
      messageId,
    });
  }

  /** Ask the agent to stop the reply to one message. */
  cancel(
    person: ChatPerson,
    agentId: string,
    threadId: string,
    messageId: string,
  ): Promise<unknown> {
    return this.#call(person, CHAT_API_ROUTES[7], {
      agentId,
      threadId,
      messageId,
    });
  }

  /** An assistant message's attachment bytes and file name. */
  getAttachment(
    person: ChatPerson,
    agentId: string,
    threadId: string,
    messageId: string,
  ): Promise<ChatAttachment> {
    return this.#call<ChatAttachment>(
      person,
      CHAT_API_ROUTES[8],
      { agentId, threadId, messageId },
      {
        parse: async (response) => {
          const filename = filenameOf(response);
          return {
            ...(filename ? { filename } : {}),
            bytes: new Uint8Array(await response.arrayBuffer()),
          };
        },
      },
    );
  }

  /** Build, check against the allow-list and origin, then send. */
  #call<T = unknown>(
    person: ChatPerson,
    route: ChatRoute,
    params: Record<string, string>,
    options: CallOptions<T> = {},
  ): Promise<T> {
    const email = person.email?.trim();
    if (!email) {
      return Promise.reject(
        new UpstreamError("admin-chat", "admin-chat request needs a person"),
      );
    }
    let refused = false;
    const path = route.path.replace(/\{(\w+)\}/g, (_, name: string) => {
      const value = params[name] ?? "";
      if (isDotOrEmpty(value)) refused = true;
      return encodeURIComponent(value);
    });
    const url = buildUpstreamUrl(this.#config.baseUrl, path, options.query);
    const relative = url.pathname.startsWith(`${this.#basePath}/`)
      ? url.pathname.slice(this.#basePath.length)
      : "";
    if (
      refused ||
      url.origin !== this.#base.origin ||
      url.username !== "" ||
      url.password !== "" ||
      !isAllowedChatRequest(route.method, relative)
    ) {
      return Promise.reject(new UpstreamError("admin-chat", REFUSED));
    }

    const headers: Record<string, string> = {
      authorization: `Bearer ${this.#config.key}`,
      accept: "application/json",
      "x-chat-person-email": email,
    };
    const name = person.name?.trim();
    if (name) headers["x-chat-person-name"] = name;
    if (options.body !== undefined)
      headers["content-type"] = "application/json";

    return this.#slots.run(() =>
      sendUpstreamRequest<T>({
        upstream: "admin-chat",
        url,
        init: {
          method: route.method,
          headers,
          redirect: "error",
          ...(options.body !== undefined
            ? { body: JSON.stringify(options.body) }
            : {}),
        },
        timeoutMs: this.#timeoutMs,
        fetchImpl: this.#config.fetchImpl,
        logFailure: this.#config.logFailure,
        ...(options.parse ? { parse: options.parse } : {}),
      }),
    );
  }
}
