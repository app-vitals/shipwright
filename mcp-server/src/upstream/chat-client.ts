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
 *
 * Waiting for a reply (waitForReply) is a loop of short GETs of one message,
 * modelled on the platform's ask loop: each poll takes a concurrency slot
 * only for its own request and the sleep between polls holds none, so a
 * waiting call never starves other tool calls. The wait is capped by the
 * configured maximum (SHIPWRIGHT_MCP_SERVER_CHAT_MAX_WAIT_SECONDS, default
 * 45); the clock and sleep are injectable.
 *
 * A refusal from the admin (4xx) becomes an UpstreamError whose message says
 * what happened: a fixed sentence per status plus the admin's own `error`
 * text, which the admin chat API writes for clients. That text is cut to one
 * short line with control characters removed, and the chat key and admin
 * host are masked out of it, so it is safe to show.
 */

import {
  DEFAULT_CHAT_MAX_FILE_BYTES,
  DEFAULT_CHAT_MAX_WAIT_SECONDS,
} from "../config.ts";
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
  /** Longest wait for a reply, in seconds (default 45). */
  maxWaitSeconds?: number;
  /** Largest inline file chat tools may send, in bytes (default 1 MB). */
  maxFileBytes?: number;
  /** Gap between polls while waiting, in ms (default 1000). */
  pollIntervalMs?: number;
  /** Injected clock (epoch ms) for waiting; defaults to Date.now. */
  now?: () => number;
  /** Injected sleep for waiting; defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
}

export const DEFAULT_CHAT_POLL_INTERVAL_MS = 1000;

const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** One message, addressed the way the admin chat API addresses it. */
export interface ChatMessageRef {
  agentId: string;
  threadId: string;
  messageId: string;
}

/**
 * True while the admin says a user message is still waiting on the agent
 * (`queued` or `working`). The state comes from the admin's response; the
 * client only reads it.
 */
export function isAwaitingReply(result: unknown): boolean {
  const state = (result as { message?: { state?: { state?: unknown } } } | null)
    ?.message?.state?.state;
  return state === "queued" || state === "working";
}

const STATUS_TEXT: Record<number, string> = {
  400: "the admin chat API refused the request as invalid",
  401: "the admin chat API did not accept this server's chat key",
  403: "not allowed",
  404: "not found, or you do not have access to it",
  409: "conflict",
  413: "too large",
  415: "file type not allowed",
  429: "rate limited",
};

const MAX_DETAIL_CHARS = 300;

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

/** An inline file sent with a message: name plus exactly one of the contents. */
export interface ChatInlineFile {
  name: string;
  text?: string;
  contentBase64?: string;
  mimeType?: string;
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
  readonly #maxWaitSeconds: number;
  /** Largest inline file in decoded bytes; chat_send refuses a larger one. */
  readonly maxFileBytes: number;

  constructor(config: ChatClientConfig) {
    this.#config = config;
    this.#base = new URL(config.baseUrl);
    this.#basePath = this.#base.pathname.replace(/\/+$/, "");
    const limits = upstreamLimits(config);
    this.#timeoutMs = limits.timeoutMs;
    this.#slots = createSlots(limits.maxInFlight);
    const max = config.maxWaitSeconds;
    this.#maxWaitSeconds =
      max !== undefined && Number.isFinite(max) && max >= 0
        ? max
        : DEFAULT_CHAT_MAX_WAIT_SECONDS;
    this.maxFileBytes = config.maxFileBytes ?? DEFAULT_CHAT_MAX_FILE_BYTES;
  }

  /**
   * Poll one message until the admin reports it is no longer waiting on the
   * agent, or `waitSeconds` (capped at the configured maximum) runs out.
   * `first` is a result already in hand (the send's response): while it is
   * waiting it stands in for the first poll; when it is answered and already
   * carries the reply it is returned without a request (a send response has
   * no reply, so an answered one is read once). Returns the last result.
   */
  async waitForReply(
    person: ChatPerson,
    ref: ChatMessageRef,
    waitSeconds: number,
    first?: unknown,
  ): Promise<unknown> {
    const now = this.#config.now ?? Date.now;
    const sleep = this.#config.sleep ?? realSleep;
    const interval =
      this.#config.pollIntervalMs ?? DEFAULT_CHAT_POLL_INTERVAL_MS;
    const budget = Math.max(0, Math.min(waitSeconds, this.#maxWaitSeconds));
    const deadline = now() + budget * 1000;
    const hasReply =
      (first as { reply?: unknown } | null | undefined)?.reply != null;
    const usable = first !== undefined && (isAwaitingReply(first) || hasReply);
    let result = !usable
      ? await this.getMessage(person, ref.agentId, ref.threadId, ref.messageId)
      : first;
    while (isAwaitingReply(result)) {
      const remaining = deadline - now();
      if (remaining <= 0) break;
      // The sleep holds no concurrency slot; only the poll below takes one.
      await sleep(Math.min(interval, remaining));
      result = await this.getMessage(
        person,
        ref.agentId,
        ref.threadId,
        ref.messageId,
      );
    }
    return result;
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
        describeFailure: (response) => this.#describeFailure(response),
        ...(options.parse ? { parse: options.parse } : {}),
      }),
    );
  }

  /** A safe, readable sentence for an admin refusal (see the module header). */
  async #describeFailure(response: Response): Promise<string | undefined> {
    const base = STATUS_TEXT[response.status];
    if (!base) {
      return response.status >= 500
        ? "the admin chat API is unavailable; try again later"
        : undefined;
    }
    let body: { error?: unknown; retryAfterSeconds?: unknown } = {};
    try {
      const parsed = JSON.parse(await response.text());
      if (parsed && typeof parsed === "object") body = parsed;
    } catch {
      // Not JSON: the fixed sentence alone.
    }
    const parts = [base];
    const detail = this.#safeDetail(body.error);
    if (detail) parts.push(detail);
    const retry = Number(
      body.retryAfterSeconds ?? response.headers.get("retry-after"),
    );
    if (response.status === 429 && Number.isInteger(retry) && retry > 0) {
      parts.push(`retry after ${retry} seconds`);
    }
    return parts.join(": ");
  }

  #safeDetail(raw: unknown): string | undefined {
    if (typeof raw !== "string") return undefined;
    // Control characters (C0 and DEL) become spaces, then whitespace folds.
    let text = Array.from(raw, (ch) => {
      const code = ch.charCodeAt(0);
      return code < 0x20 || code === 0x7f ? " " : ch;
    })
      .join("")
      .replace(/\s+/g, " ")
      .trim();
    for (const secret of [
      this.#config.key,
      this.#base.host,
      this.#base.hostname,
    ]) {
      if (secret) text = text.split(secret).join("[redacted]");
    }
    if (text.length > MAX_DETAIL_CHARS) {
      text = `${text.slice(0, MAX_DETAIL_CHARS - 3)}...`;
    }
    return text || undefined;
  }
}
