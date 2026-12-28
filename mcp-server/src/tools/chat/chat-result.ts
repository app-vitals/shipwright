/**
 * tools/chat/chat-result.ts
 * Shaping and size-capping chat tool results. Tool results are JSON text
 * capped at MAX_RESULT_BYTES; a result that would exceed it keeps the newest
 * content (lists from the admin chat API are newest first, so the kept prefix
 * is the newest), says `truncated: true` and keeps the console link so the
 * caller can open the rest. No rule lives here: state, order and access are
 * the admin's.
 */

import {
  buildEnvelope,
  type Envelope,
  MAX_RESULT_BYTES,
} from "../../envelope.ts";
import { UpstreamError } from "../../upstream/upstream-request.ts";

const size = (v: unknown): number =>
  Buffer.byteLength(JSON.stringify(v), "utf8");

type Row = Record<string, unknown>;

const asRow = (v: unknown): Row =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {};

/** Room left for `data` once fixed extras (thread, link) are in the result. */
const ENVELOPE_SLACK = 64;

/**
 * An envelope for a newest-first list plus extras (thread, link) that always
 * survive the cap. When even the newest row does not fit, the newest row is
 * returned with its text cut.
 */
export function chatEnvelope<T>(
  input: Parameters<typeof buildEnvelope<T[]>>[0],
  extras: Row = {},
  maxBytes: number = MAX_RESULT_BYTES,
): Envelope<T[]> & Row {
  const room = maxBytes - size(extras) - ENVELOPE_SLACK;
  const env = buildEnvelope(input, room);
  const first = input.data[0];
  if (env.truncated && env.returned === 0 && first !== undefined) {
    env.data = [cutText(first, room - size(env)) as T];
    env.returned = 1;
    env.notes = [
      ...(input.notes ?? []),
      "Result truncated: the newest item's text was cut to fit; open the link for the full thread.",
    ];
  }
  return { ...env, ...extras };
}

/** A copy of `row` whose `text` is cut so the row fits `bytes` (best effort). */
function cutText(row: unknown, bytes: number): unknown {
  const r = asRow(row);
  if (typeof r.text !== "string") return row;
  const overhead = size({ ...r, text: "" });
  let text = r.text;
  // Shrink until it fits; JSON escaping can make bytes exceed characters.
  let limit = Math.max(0, bytes - overhead);
  while (limit > 0 && size({ ...r, text: text.slice(0, limit) }) > bytes) {
    limit = Math.floor(limit * 0.9);
  }
  text = text.slice(0, limit);
  return { ...r, text, textTruncated: true };
}

/** Read a required id from an admin response, or fail with a safe error. */
export function idOf(value: unknown): string {
  const id = asRow(value).id;
  if (typeof id !== "string" || !id) {
    throw new UpstreamError(
      "admin-chat",
      "admin-chat upstream returned an unexpected response (no id)",
    );
  }
  return id;
}

/** `{ message, reply, link }` (send, get message, cancel) as one tool result. */
export interface ChatMessageResult {
  agentId: string;
  threadId: string;
  messageId: string;
  /** queued, working, replied, cancelled, stalled, incomplete (the admin's). */
  state: string | null;
  /** The admin's full state: phase, seconds since heartbeat, reply id, ... */
  status: unknown;
  /** The agent's reply once it arrived, else null. */
  reply: unknown;
  link: string | null;
  notes: string[];
  truncated?: true;
  [key: string]: unknown;
}

export function messageResult(
  ref: { agentId: string; threadId: string },
  response: unknown,
  extras: { link?: unknown; notes?: string[]; [key: string]: unknown } = {},
  maxBytes: number = MAX_RESULT_BYTES,
): ChatMessageResult {
  const r = asRow(response);
  const message = asRow(r.message);
  const status = message.state ?? null;
  const { link: extraLink, notes = [], ...rest } = extras;
  const link =
    typeof r.link === "string"
      ? r.link
      : typeof extraLink === "string"
        ? extraLink
        : null;
  const result: ChatMessageResult = {
    agentId: ref.agentId,
    threadId: ref.threadId,
    messageId: idOf(message),
    state:
      typeof asRow(status).state === "string"
        ? (asRow(status).state as string)
        : null,
    status,
    reply: r.reply ?? null,
    link,
    notes: [...notes],
    ...rest,
  };
  if (size(result) <= maxBytes || !result.reply) return result;
  // Bytes left for the reply object itself, with room for the note and flag.
  const room = maxBytes - (size(result) - size(result.reply)) - 200;
  return {
    ...result,
    reply: cutText(result.reply, room),
    truncated: true,
    notes: [
      ...result.notes,
      "Reply truncated to fit the result size cap; open the link for the full reply.",
    ],
  };
}
