import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SEEDED_REASON_CODES } from "../task-store/src/reason-code.ts";
import {
  applyBlock,
  GUIDANCE,
  renderBlock,
  UNBLOCK_SKILL,
} from "./generate-unblock-table.ts";

const read = (root: string): string =>
  readFileSync(join(import.meta.dir, "..", root, UNBLOCK_SKILL), "utf8");

describe("unblock tables match the code table", () => {
  it("in the plugin source", () => {
    const source = read("plugin-src/shipwright");
    expect(applyBlock(source)).toBe(source);
  });

  it("in the generated plugin", () => {
    const output = read("plugins/shipwright");
    // The generator expands `{% include %}` tags, so compare up to the first one.
    for (const line of renderBlock().split("\n"))
      expect(output).toContain(line.split("{%")[0] as string);
  });

  it("list every pattern marked inUnblock", () => {
    const block = renderBlock();
    for (const row of SEEDED_REASON_CODES.filter((r) => r.inUnblock)) {
      expect(block).toContain(`\`${row.code}\``);
      for (const text of [row.prefix, row.substring])
        if (text !== undefined) expect(block).toContain(`\`${text}\``);
    }
    expect(block).toContain("`other`");
  });

  it("refuse a listed row with no guidance, and guidance with no row", () => {
    const { main_red: _, ...rest } = GUIDANCE;
    expect(() => renderBlock(rest)).toThrow("missing [main_red]");
    expect(() =>
      renderBlock({
        ...GUIDANCE,
        nope: { phase: "x", note: "", fields: "x" },
      }),
    ).toThrow("unused [nope]");
  });
});
