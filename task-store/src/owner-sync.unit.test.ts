import { describe, expect, it } from "bun:test";
import {
  createPrincipalLookup,
  lookupPrincipalSafe,
  NO_MATCH_OWNER_ID,
  type PrincipalLookup,
  resolveOwnerFilter,
  resolveOwnerFilterWithStatus,
  resolveSessionOwnerFields,
} from "./owner-sync.ts";

const found: PrincipalLookup = async (email) =>
  email === "a@x.com" ? { id: "mem_a", type: "user" } : null;

describe("resolveSessionOwnerFields", () => {
  it("owner null clears the principal", async () => {
    const r = await resolveSessionOwnerFields({ owner: null }, found);
    expect(r).toEqual({ ownerId: null, ownerType: null });
  });

  it("explicit ownerId wins over the lookup", async () => {
    let called = false;
    const r = await resolveSessionOwnerFields(
      { owner: "a@x.com", ownerId: "agt_1", ownerType: "agent" },
      async () => {
        called = true;
        return null;
      },
    );
    expect(called).toBe(false);
    expect(r).toEqual({ ownerId: "agt_1", ownerType: "agent" });
  });

  it("explicit ownerId without ownerType clears the previous type", async () => {
    const r = await resolveSessionOwnerFields(
      { owner: "a@x.com", ownerId: "mem_1" },
      found,
    );
    expect(r).toEqual({ ownerId: "mem_1", ownerType: null });
  });

  it("an email resolves to the matching principal, never stored", async () => {
    const r = await resolveSessionOwnerFields({ owner: "A@x.com" }, found);
    expect(r).toEqual({ ownerId: "mem_a", ownerType: "user" });
    expect(r).not.toHaveProperty("owner");
  });

  it("an email with no match leaves the principal untouched", async () => {
    const r = await resolveSessionOwnerFields({ owner: "nobody@x.com" }, found);
    expect(r).toEqual({});
  });

  it("lookup outage leaves the principal untouched without throwing", async () => {
    const r = await resolveSessionOwnerFields(
      { owner: "a@x.com" },
      async () => {
        throw new Error("down");
      },
    );
    expect(r).toEqual({});
  });

  it("no lookup configured leaves the principal untouched", async () => {
    const r = await resolveSessionOwnerFields({ owner: "a@x.com" }, undefined);
    expect(r).toEqual({});
  });

  it("patch without owner or ownerId only carries the type", async () => {
    const r = await resolveSessionOwnerFields({ ownerType: "user" }, found);
    expect(r).toEqual({ ownerType: "user" });
  });
});

describe("resolveOwnerFilter", () => {
  it("passes filters without an owner through untouched", async () => {
    const f = { ownerId: "mem_x" };
    expect(await resolveOwnerFilter(f, found)).toBe(f);
  });

  it("resolves an owner email to ownerId", async () => {
    expect(await resolveOwnerFilter({ owner: "a@x.com" }, found)).toEqual({
      ownerId: "mem_a",
    });
  });

  it("an explicit ownerId wins and skips the lookup", async () => {
    let called = false;
    const r = await resolveOwnerFilter(
      { owner: "a@x.com", ownerId: "mem_z" },
      async () => {
        called = true;
        return null;
      },
    );
    expect(called).toBe(false);
    expect(r).toEqual({ ownerId: "mem_z" });
  });

  it("an email with no principal matches nothing", async () => {
    expect(await resolveOwnerFilter({ owner: "nobody@x.com" }, found)).toEqual({
      ownerId: NO_MATCH_OWNER_ID,
    });
    expect(await resolveOwnerFilter({ owner: "a@x.com" }, undefined)).toEqual({
      ownerId: NO_MATCH_OWNER_ID,
    });
  });
});

describe("resolveOwnerFilterWithStatus", () => {
  it("has no status without an owner filter", async () => {
    const r = await resolveOwnerFilterWithStatus({ ownerId: "mem_x" }, found);
    expect(r.ownerLookup).toBeUndefined();
    expect(r.filters).toEqual({ ownerId: "mem_x" });
  });

  it("ok when the email resolves", async () => {
    const r = await resolveOwnerFilterWithStatus({ owner: "a@x.com" }, found);
    expect(r).toEqual({ filters: { ownerId: "mem_a" }, ownerLookup: "ok" });
  });

  it("ok when an explicit ownerId wins", async () => {
    const r = await resolveOwnerFilterWithStatus(
      { owner: "nobody@x.com", ownerId: "mem_z" },
      found,
    );
    expect(r).toEqual({ filters: { ownerId: "mem_z" }, ownerLookup: "ok" });
  });

  it("unavailable on no match, a throwing lookup, or no lookup", async () => {
    const boom: PrincipalLookup = async () => {
      throw new Error("outage");
    };
    for (const lookup of [found, boom, undefined]) {
      const r = await resolveOwnerFilterWithStatus(
        { owner: "nobody@x.com" },
        lookup,
      );
      expect(r).toEqual({
        filters: { ownerId: NO_MATCH_OWNER_ID },
        ownerLookup: "unavailable",
      });
    }
  });
});

describe("lookupPrincipalSafe", () => {
  it("times out a hung lookup", async () => {
    const r = await lookupPrincipalSafe(
      "a@x.com",
      () => new Promise(() => {}),
      20,
    );
    expect(r).toBeNull();
  });
});

describe("createPrincipalLookup", () => {
  const mk = (res: Response | Error) =>
    createPrincipalLookup("http://admin/", "k", {
      fetch: (async () => {
        if (res instanceof Error) throw res;
        return res;
      }) as unknown as typeof fetch,
    });
  it("maps 200, 404 and errors", async () => {
    expect(
      await mk(Response.json({ id: "m1", type: "user" }))("a@x.com"),
    ).toEqual({ id: "m1", type: "user" });
    expect(await mk(new Response("", { status: 404 }))("a@x.com")).toBeNull();
    await expect(
      mk(new Response("", { status: 500 }))("a@x.com"),
    ).rejects.toThrow();
    await expect(mk(Response.json({ id: 1 }))("a@x.com")).rejects.toThrow();
  });
});
