/**
 * Runtime parity: admin's mirrored parseDependency() must behave identically
 * to task-store's.
 */

import { describe, expect, it } from "bun:test";
import {
  DEPENDENCY_GATES as ADMIN_GATES,
  parseDependency as adminParse,
} from "@shipwright/admin/coding/parse-dependency";
import {
  DEPENDENCY_GATES,
  parseDependency,
} from "./dependency.ts";

describe("admin parseDependency mirror parity", () => {
  it("has the same gate list", () => {
    expect([...ADMIN_GATES]).toEqual([...DEPENDENCY_GATES]);
  });

  it("parses every sample identically", () => {
    for (const e of [
      "A",
      "A@released",
      "A@deployed",
      "A@merged",
      "@released",
      "a@b@deployed",
      "",
      "A@",
    ])
      expect(adminParse(e)).toEqual(parseDependency(e));
  });
});
