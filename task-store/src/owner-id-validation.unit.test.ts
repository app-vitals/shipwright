import { describe, expect, it } from "bun:test";
import { BadRequestError } from "./errors.ts";
import { optOwnerType } from "./owner-types.ts";
import { assertTaskFieldTypes } from "./routes/tasks.ts";

describe("ownerId/ownerType request validation (ACM-3.1)", () => {
  it("accepts a valid principal on a task body", () => {
    expect(() =>
      assertTaskFieldTypes({ ownerId: "mem_1", ownerType: "user" }),
    ).not.toThrow();
    expect(() =>
      assertTaskFieldTypes({ ownerId: null, ownerType: null }),
    ).not.toThrow();
  });

  it("rejects an unknown ownerType and a non-string ownerId", () => {
    expect(() => assertTaskFieldTypes({ ownerType: "team" })).toThrow(
      BadRequestError,
    );
    expect(() => assertTaskFieldTypes({ ownerId: 5 })).toThrow(BadRequestError);
  });

  it("optOwnerType distinguishes absent, null and valid", () => {
    expect(optOwnerType({})).toBeUndefined();
    expect(optOwnerType({ ownerType: null })).toBeNull();
    expect(optOwnerType({ ownerType: "agent" })).toBe("agent");
    expect(() => optOwnerType({ ownerType: "x" })).toThrow(BadRequestError);
  });
});
