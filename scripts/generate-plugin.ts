/**
 * scripts/generate-plugin.ts
 * Render the provider-neutral plugin sources under `plugin-src/` into the
 * checked-in `plugins/shipwright/` tree, or verify that tree is current.
 *
 *   bun run generate:plugin   write generated files
 *   bun run check:plugin      fail if any generated file is stale or orphaned
 *
 * The mappings live in `plugin-src/plugin-gen.json`.
 */

import { join } from "node:path";
import {
  check,
  generate,
  PluginGenError,
} from "@app-vitals/agent-lib/plugin-gen";

export const GENERATE_COMMAND = "bun run generate:plugin";

const root = join(import.meta.dir, "..");

export function main(argv: readonly string[]): number {
  const mode = argv[0] ?? "generate";
  try {
    if (mode === "generate") {
      const result = generate({ root });
      for (const path of result.written) console.log(`wrote ${path}`);
      for (const path of result.removed) console.log(`removed ${path}`);
      return 0;
    }
    if (mode === "check") {
      const result = check({ root, command: GENERATE_COMMAND });
      for (const problem of result.problems) console.error(problem.message);
      if (!result.ok) return 1;
      console.log("generate-plugin: generated files are up to date");
      return 0;
    }
    console.error("usage: generate-plugin.ts [generate|check]");
    return 2;
  } catch (err) {
    if (!(err instanceof PluginGenError)) throw err;
    console.error(err.message);
    return 1;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
