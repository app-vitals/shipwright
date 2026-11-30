import { describe, expect, it } from "bun:test";
import { mergePatch } from "./merge-patch.ts";

describe("mergePatch (RFC 7396)", () => {
  it("merges nested objects recursively", () => {
    expect(mergePatch({ a: { b: 1 } }, { a: { c: 2 } })).toEqual({
      a: { b: 1, c: 2 },
    });
  });

  it("null deletes a key", () => {
    expect(mergePatch({ a: 1, b: 2 }, { a: null })).toEqual({ b: 2 });
  });

  it("null deletes a nested key", () => {
    expect(mergePatch({ a: { b: 1, c: 2 } }, { a: { b: null } })).toEqual({
      a: { c: 2 },
    });
  });

  it("deleting a missing key is a no-op", () => {
    expect(mergePatch({ a: 1 }, { z: null })).toEqual({ a: 1 });
  });

  it("arrays replace rather than concatenate", () => {
    expect(mergePatch({ a: [1, 2] }, { a: [3] })).toEqual({ a: [3] });
  });

  it("an object replaces a scalar and a scalar replaces an object", () => {
    expect(mergePatch({ a: 1 }, { a: { b: 2 } })).toEqual({ a: { b: 2 } });
    expect(mergePatch({ a: { b: 2 } }, { a: 1 })).toEqual({ a: 1 });
  });

  it("creates the object when the target is null or not an object", () => {
    expect(mergePatch(null, { a: 1 })).toEqual({ a: 1 });
    expect(mergePatch([1], { a: 1 })).toEqual({ a: 1 });
  });

  it("strips null keys inside a patch applied to an empty target", () => {
    expect(mergePatch(null, { a: { b: null, c: 1 } })).toEqual({ a: { c: 1 } });
  });

  it("a non-object patch replaces the target wholesale", () => {
    expect(mergePatch({ a: 1 }, [1])).toEqual([1]);
    expect(mergePatch({ a: 1 }, 5)).toBe(5);
  });

  it("does not mutate its inputs", () => {
    const target = { a: { b: 1 } };
    mergePatch(target, { a: { c: 2 } });
    expect(target).toEqual({ a: { b: 1 } });
  });
});
