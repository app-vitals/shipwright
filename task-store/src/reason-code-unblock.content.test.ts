import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SEEDED_REASON_CODES } from "./reason-code";

const unblock = readFileSync(
  join(import.meta.dir, "../../plugins/shipwright/skills/unblock/SKILL.md"),
  "utf8",
);

describe("unblock.md stays in sync with the seeded reason-code table", () => {
  for (const row of SEEDED_REASON_CODES.filter((r) => r.inUnblock)) {
    for (const text of [row.prefix, row.substring]) {
      if (text === undefined) continue;
      it(`lists the ${row.code} pattern "${text}"`, () => {
        expect(unblock).toContain(text);
      });
    }
  }
});
