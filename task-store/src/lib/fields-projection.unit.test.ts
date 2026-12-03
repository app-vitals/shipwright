import { describe, expect, it } from "bun:test";
import { BadRequestError } from "../errors.ts";
import {
  assertProjectedLimit,
  type FieldsSpec,
  parseFields,
  parseFieldsParam,
  projectRecord,
} from "./fields-projection.ts";

const spec: FieldsSpec = {
  stored: ["id", "a", "b", "createdAt"],
  derived: { d: ["a", "b"] },
  always: ["id"],
  sortFields: ["createdAt", "id"],
  maxLimit: 10,
};

describe("parseFields", () => {
  it("selects requested + always + sort fields and tracks derived", () => {
    const p = parseFields("a, d,a", spec);
    expect(p.requested).toEqual(["a", "d"]);
    expect(p.output).toEqual(["id", "a", "d"]);
    expect([...p.derived]).toEqual(["d"]);
    expect(Object.keys(p.select).sort()).toEqual(["a", "b", "createdAt", "id"]);
  });

  it("does not select derived dependencies when the derived field is absent", () => {
    expect(Object.keys(parseFields("a", spec).select).sort()).toEqual([
      "a",
      "createdAt",
      "id",
    ]);
  });

  it("names the unknown field in a 400", () => {
    expect(() => parseFields("a,nope", spec)).toThrow(BadRequestError);
    expect(() => parseFields("a,nope", spec)).toThrow(/nope/);
  });

  it("rejects an empty list", () => {
    expect(() => parseFields(" , ", spec)).toThrow(BadRequestError);
  });

  it("returns undefined when absent", () => {
    expect(parseFieldsParam(undefined, spec)).toBeUndefined();
  });
});

describe("assertProjectedLimit / projectRecord", () => {
  it("enforces the projected max", () => {
    expect(() => assertProjectedLimit("11", spec)).toThrow(BadRequestError);
    expect(() => assertProjectedLimit("10", spec)).not.toThrow();
    expect(() => assertProjectedLimit(undefined, spec)).not.toThrow();
  });

  it("strips non-requested internal fields", () => {
    const p = parseFields("a", spec);
    expect(
      projectRecord({ id: "1", a: 1, b: 2, createdAt: new Date() }, p),
    ).toEqual({ id: "1", a: 1 });
  });
});
