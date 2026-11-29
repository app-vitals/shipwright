import { describe, expect, it } from "bun:test";
import { BadRequestError } from "./errors.ts";
import { optOwnerType } from "./owner-types.ts";
import { assertTaskFieldTypes } from "./routes/tasks.ts";

describe("ownerId/ownerType request validation (ACM-3.1)", () => {
  it("ignores owner fields on a task body instead of validating them (ACM-8.6)", () => {
    expect(() =>
      assertTaskFieldTypes({ ownerId: "mem_1", ownerType: "user" }),
    ).not.toThrow();
    expect(() =>
      assertTaskFieldTypes({ ownerType: "team", ownerId: 5 }),
    ).not.toThrow();
  });

  it("optOwnerType distinguishes absent, null and valid", () => {
    expect(optOwnerType({})).toBeUndefined();
    expect(optOwnerType({ ownerType: null })).toBeNull();
    expect(optOwnerType({ ownerType: "agent" })).toBe("agent");
    expect(() => optOwnerType({ ownerType: "x" })).toThrow(BadRequestError);
  });
});
