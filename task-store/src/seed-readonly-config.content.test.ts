/**
 * Config contract: TASK_STORE_SEED_READONLY_TOKEN is read by main.ts and
 * documented in both the config reference and the site config-vars table.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const VAR = "TASK_STORE_SEED_READONLY_TOKEN";
const root = join(import.meta.dir, "..", "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

describe("TASK_STORE_SEED_READONLY_TOKEN config", () => {
  it("is read by task-store main.ts and seeded via seedReadOnly", () => {
    const main = read("task-store/src/main.ts");
    expect(main).toContain(`process.env.${VAR}`);
    expect(main).toContain("seedReadOnly(");
  });

  it("is documented in docs/configuration-agent.md", () => {
    expect(read("docs/configuration-agent.md")).toContain(`\`${VAR}\``);
  });

  it("is listed in site/src/data/config-vars.ts", () => {
    expect(read("site/src/data/config-vars.ts")).toContain(`name: "${VAR}"`);
  });
});
