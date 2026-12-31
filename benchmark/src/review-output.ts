/**
 * Whether an answer is valid review contract output: the findings list, each
 * finding's fields that scoring reads, and the recommendation. The contract's
 * other fields are not checked, since live review does not retry over them.
 */
import {
  assertSupportedSchema,
  type FieldError,
  type Schema,
  validate,
} from "../../plugins/shipwright/scripts/config-schemas.ts";
import schema from "../schemas/review-output.schema.json" with { type: "json" };

assertSupportedSchema(schema, "review-output.schema.json");

/** Each missing or malformed field; empty for a valid answer. */
export function outputViolations(answer: unknown): FieldError[] {
  return validate(answer, schema as Schema);
}
