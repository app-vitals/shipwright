/**
 * task-data-move-image.content.test.ts
 *
 * multi-account-3.3: the task-data move tool must run inside the released
 * task-store image. The Dockerfile copies the whole build context, so this
 * checks that .dockerignore keeps the tool and its example mapping, and that
 * the image build runs the tool's --help as a guard (it fails the build if
 * the script or anything it imports is missing).
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isExcluded, parseDockerignore } from "./dockerignore-context.ts";

const ROOT = import.meta.dir;
const dockerfile = readFileSync(join(ROOT, "task-store", "Dockerfile"), "utf8");
const rules = parseDockerignore(
  readFileSync(join(ROOT, ".dockerignore"), "utf8"),
);

const TOOL_FILES = [
  "task-store/src/move-task-data.ts",
  "task-store/src/task-data-move.ts",
  "task-store/task-data-move.example.json",
];

describe("task-data move tool in the task-store image", () => {
  it("copies the whole build context into the image", () => {
    expect(dockerfile).toMatch(/^COPY \. \.$/m);
  });

  it.each(TOOL_FILES)("keeps %s in the build context", (path) => {
    expect(isExcluded(rules, path)).toBe(false);
  });

  it("runs the tool's --help during the build, after prisma generate", () => {
    const generate = dockerfile.indexOf("bunx prisma generate");
    const guard = dockerfile.indexOf(
      "RUN bun task-store/src/move-task-data.ts --help",
    );
    expect(generate).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(generate);
    expect(guard).toBeLessThan(dockerfile.indexOf("USER 1000"));
  });
});
