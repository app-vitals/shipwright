import { describe, expect, it } from "bun:test";
import { isOwnerType, OWNER_TYPES } from "./owner-types.ts";

describe("owner-types", () => {
  it("accepts user and agent only", () => {
    expect([...OWNER_TYPES]).toEqual(["user", "agent"]);
    expect(isOwnerType("user")).toBe(true);
    expect(isOwnerType("agent")).toBe(true);
    for (const v of ["team", "User", "", null, undefined, 1]) {
      expect(isOwnerType(v)).toBe(false);
    }
  });
});
