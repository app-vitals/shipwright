/**
 * task-store/src/routes/reason-code-field.ts
 *
 * The optional `reasonCode` request field shared by the task and PR write routes
 * (pipeline-friction 1.3).
 */

import { BadRequestError } from "../errors.ts";

/**
 * Pipeline-friction 1.3: the optional `reasonCode` request field is stored on the
 * record as `blockedReasonCode`. An explicit non-blank code wins over parsing the
 * reason text when the block episode opens. A blank string or null clears it.
 * Absent changes nothing, so an older plugin keeps working.
 */
export function moveReasonCode(body: Record<string, unknown>): void {
  if (!("reasonCode" in body)) return;
  const code = body.reasonCode;
  delete body.reasonCode;
  if (code === undefined) return;
  if (code !== null && typeof code !== "string") {
    throw new BadRequestError("reasonCode must be a string or null");
  }
  body.blockedReasonCode =
    typeof code === "string" && code.trim() !== "" ? code.trim() : null;
}
