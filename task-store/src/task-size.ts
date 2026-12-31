/**
 * task-store/src/task-size.ts
 *
 * The size limit on a task's text: one oversized row can cost more memory to
 * read than the service has. Checked on the values a write would store, so a
 * task that is already over the limit can still change status.
 *
 * Characters are Unicode code points (Postgres `char_length`); metadata is
 * measured as compact JSON. The migration that trimmed stored rows
 * (20261229000000_limit_task_size) measures the same way.
 */

import { PayloadTooLargeError } from "./errors.ts";

export const MAX_TASK_DESCRIPTION_CHARS = 50_000;
export const MAX_TASK_METADATA_CHARS = 50_000;

/** The rule as the API reference states it. */
export const TASK_SIZE_LIMITS_DESCRIPTION = `Size limits: \`description\` at most ${MAX_TASK_DESCRIPTION_CHARS} characters and \`metadata\` at most ${MAX_TASK_METADATA_CHARS} characters as compact JSON (characters are Unicode code points).`;

/** The 413 response every task-writing route declares. */
export const TASK_TOO_LARGE_RESPONSE_DESCRIPTION =
  "Payload too large — a description or metadata is over its size limit (the message names the field, the limit and the size); nothing was written";

/** Throws a 413 when a field being written is over its limit. */
export function assertTaskSize(
  data: { id?: string; description?: unknown; metadata?: unknown },
  taskId: string | undefined = data.id,
): void {
  const { description, metadata } = data;
  if (typeof description === "string") {
    assertWithin(
      taskId,
      "description",
      description,
      MAX_TASK_DESCRIPTION_CHARS,
    );
  }
  if (metadata !== undefined && metadata !== null) {
    assertWithin(
      taskId,
      "metadata",
      JSON.stringify(metadata),
      MAX_TASK_METADATA_CHARS,
    );
  }
}

function assertWithin(
  taskId: string | undefined,
  field: "description" | "metadata",
  value: string,
  limit: number,
): void {
  // .length counts UTF-16 units, never fewer than the code points.
  if (value.length <= limit) return;
  let size = 0;
  for (const _ of value) size++;
  if (size <= limit) return;
  const what = field === "metadata" ? "metadata (as compact JSON)" : field;
  throw new PayloadTooLargeError(
    `${taskId ? `task '${taskId}': ` : ""}${what} is ${size} characters; the limit is ${limit}`,
  );
}
