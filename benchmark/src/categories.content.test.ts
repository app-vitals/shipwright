/** The label categories are the review contract's finding categories. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import caseSchema from "../schemas/case.schema.json" with { type: "json" };

const contract = readFileSync(
  join(
    import.meta.dir,
    "../../plugins/shipwright/references/methodology-contracts/review.md",
  ),
  "utf8",
);
const labels = caseSchema.properties.labels.items.properties.category.enum;

describe("label categories", () => {
  test("match the output shape's `category` field", () => {
    const shape = contract.match(/"category": "([^"]+)"/)?.[1]?.split("|");
    expect(labels).toEqual(shape as string[]);
  });

  test("match the `category` field description", () => {
    const bullet = contract.match(/- `category` — one of ([\s\S]*?)\.\n/)?.[1];
    const listed = [...(bullet ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    expect(listed).toEqual(labels);
  });
});
