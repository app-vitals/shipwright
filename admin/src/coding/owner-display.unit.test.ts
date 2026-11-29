/**
 * ACM-3.3: owner display + owner-filter mapping. Owners are principal ids
 * (ownerId); emails come from one batch lookup per rendered page.
 */

import { describe, expect, it } from "bun:test";
import {
  normalizeOwnerParam,
  ownerCellText,
  type PrincipalLookup,
  resolveOwnerEmails,
  resolveUserId,
  UNKNOWN_OWNER,
} from "./owner-display.ts";

function fakeLookup(
  members: Record<string, string | null>,
  byEmail: Record<string, string> = {},
) {
  const calls: string[][] = [];
  const lookup: PrincipalLookup = {
    async resolveMany(ids) {
      calls.push(ids);
      const principals = ids
        .filter((id) => id in members)
        .map((id) => ({
          id,
          type: members[id] === null ? ("agent" as const) : ("user" as const),
          email: members[id],
        }));
      return {
        principals,
        notFound: ids.filter((id) => !(id in members)),
      };
    },
    async findIdByEmail(email) {
      const id = byEmail[email.toLowerCase()];
      return id ? { id } : null;
    },
  };
  return { lookup, calls };
}

describe("resolveOwnerEmails", () => {
  it("resolves all distinct ids in exactly one batch call", async () => {
    const { lookup, calls } = fakeLookup({ m1: "a@x.com", m2: "b@x.com" });
    const emails = await resolveOwnerEmails(lookup, [
      "m1",
      "m2",
      "m1",
      null,
      undefined,
      "gone",
    ]);
    expect(calls).toEqual([["m1", "m2", "gone"]]);
    expect(emails).toEqual({ m1: "a@x.com", m2: "b@x.com" });
  });

  it("makes no call when there is nothing to resolve or no lookup", async () => {
    const { lookup, calls } = fakeLookup({});
    expect(await resolveOwnerEmails(lookup, [null, undefined])).toEqual({});
    expect(calls).toEqual([]);
    expect(await resolveOwnerEmails(undefined, ["m1"])).toEqual({});
  });

  it("degrades to an empty map when the lookup throws", async () => {
    const lookup: PrincipalLookup = {
      resolveMany: async () => {
        throw new Error("boom");
      },
      findIdByEmail: async () => null,
    };
    expect(await resolveOwnerEmails(lookup, ["m1"])).toEqual({});
  });

  it("omits principals without an email (agents)", async () => {
    const { lookup } = fakeLookup({ ag1: null });
    expect(await resolveOwnerEmails(lookup, ["ag1"])).toEqual({});
  });
});

describe("ownerCellText", () => {
  it("renders the resolved email", () => {
    expect(ownerCellText("m1", "old@x.com", { m1: "a@x.com" })).toBe("a@x.com");
  });
  it("renders 'unknown owner' for an unresolved id", () => {
    expect(ownerCellText("m9", "old@x.com", {})).toBe(UNKNOWN_OWNER);
    expect(UNKNOWN_OWNER).toBe("unknown owner");
  });
  it("falls back to the legacy email only when there is no ownerId", () => {
    expect(ownerCellText(null, "old@x.com", {})).toBe("old@x.com");
    expect(ownerCellText(undefined, null, {})).toBeNull();
  });
});

describe("resolveUserId / normalizeOwnerParam (filter mapping)", () => {
  it("maps the signed-in email to its member id", async () => {
    const { lookup } = fakeLookup({}, { "me@x.com": "m1" });
    expect(await resolveUserId(lookup, "ME@x.com")).toBe("m1");
    expect(await resolveUserId(lookup, "nobody@x.com")).toBeNull();
    expect(await resolveUserId(undefined, "me@x.com")).toBeNull();
    expect(await resolveUserId(lookup, "")).toBeNull();
  });

  it("passes ids and all through, and upgrades legacy email params", async () => {
    const { lookup } = fakeLookup({}, { "o@x.com": "m7" });
    expect(await normalizeOwnerParam(lookup, undefined)).toBeUndefined();
    expect(await normalizeOwnerParam(lookup, "all")).toBe("all");
    expect(await normalizeOwnerParam(lookup, "m3")).toBe("m3");
    expect(await normalizeOwnerParam(lookup, "o@x.com")).toBe("m7");
    // an unmappable legacy email stays as-is (matches nothing, never throws)
    expect(await normalizeOwnerParam(lookup, "z@x.com")).toBe("z@x.com");
  });
});
