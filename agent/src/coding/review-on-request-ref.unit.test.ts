/**
 * agent/src/coding/review-on-request-ref.unit.test.ts
 *
 * Unit tests for createReviewOnRequestRef() — pure logic, no I/O.
 */

import { describe, expect, it } from "bun:test";
import { readReviewOnRequest } from "./check-helpers.ts";
import { createReviewOnRequestRef } from "./review-on-request-ref.ts";

describe("createReviewOnRequestRef", () => {
  it("defaults to true and unsynced before any set()", () => {
    const ref = createReviewOnRequestRef();
    expect(ref.get()).toBe(true);
    expect(ref.hasSynced()).toBe(false);
  });

  it("set(false) turns it off and marks synced", () => {
    const ref = createReviewOnRequestRef();
    ref.set(false);
    expect(ref.get()).toBe(false);
    expect(ref.hasSynced()).toBe(true);
  });

  it("set(true) keeps it on and marks synced", () => {
    const ref = createReviewOnRequestRef();
    ref.set(true);
    expect(ref.get()).toBe(true);
    expect(ref.hasSynced()).toBe(true);
  });

  it("set(undefined) (bundle omits the field) is treated as true", () => {
    const ref = createReviewOnRequestRef();
    ref.set(false);
    ref.set(undefined);
    expect(ref.get()).toBe(true);
  });

  it("refs are independent", () => {
    const a = createReviewOnRequestRef();
    const b = createReviewOnRequestRef();
    a.set(false);
    expect(b.get()).toBe(true);
  });
});

describe("readReviewOnRequest", () => {
  it("returns true while unsynced", async () => {
    expect(await readReviewOnRequest(createReviewOnRequestRef())).toBe(true);
  });

  it("returns the synced value", async () => {
    const ref = createReviewOnRequestRef();
    ref.set(false);
    expect(await readReviewOnRequest(ref)).toBe(false);
  });
});
