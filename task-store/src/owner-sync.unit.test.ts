import { describe, expect, it } from "bun:test";
import {
  createPrincipalLookup,
  lookupPrincipalSafe,
  type PrincipalLookup,
  resolveSessionOwnerFields,
} from "./owner-sync.ts";

const found: PrincipalLookup = async (email) =>
  email === "a@x.com" ? { id: "mem_a", type: "user" } : null;

describe("resolveSessionOwnerFields", () => {
  it("owner null clears all three", async () => {
    const r = await resolveSessionOwnerFields(
      { owner: "a@x.com" },
      { owner: null },
      found,
    );
    expect(r).toEqual({ owner: null, ownerId: null, ownerType: null });
  });

  it("explicit ownerId wins over the lookup", async () => {
    let called = false;
    const r = await resolveSessionOwnerFields(
      { owner: null },
      { owner: "a@x.com", ownerId: "agt_1", ownerType: "agent" },
      async () => {
        called = true;
        return null;
      },
    );
    expect(called).toBe(false);
    expect(r).toEqual({
      owner: "a@x.com",
      ownerId: "agt_1",
      ownerType: "agent",
    });
  });

  it("explicit ownerId without ownerType clears the previous type", async () => {
    const r = await resolveSessionOwnerFields(
      { owner: "old@x.com" },
      { owner: "a@x.com", ownerId: "mem_1" },
      found,
    );
    expect(r).toEqual({ owner: "a@x.com", ownerId: "mem_1", ownerType: null });
  });

  it("changed email resolves the match", async () => {
    const r = await resolveSessionOwnerFields(
      { owner: "old@x.com" },
      { owner: "A@x.com" },
      found,
    );
    expect(r).toEqual({
      owner: "A@x.com",
      ownerId: "mem_a",
      ownerType: "user",
    });
  });

  it("changed email with no match clears id and type", async () => {
    const r = await resolveSessionOwnerFields(
      { owner: "a@x.com" },
      { owner: "nobody@x.com" },
      found,
    );
    expect(r).toEqual({
      owner: "nobody@x.com",
      ownerId: null,
      ownerType: null,
    });
  });

  it("unchanged email (case-insensitive) keeps the id and skips lookup", async () => {
    let called = false;
    const r = await resolveSessionOwnerFields(
      { owner: "a@x.com" },
      { owner: " A@X.com " },
      async () => {
        called = true;
        return null;
      },
    );
    expect(called).toBe(false);
    expect(r.ownerId).toBeUndefined();
    expect(r.ownerType).toBeUndefined();
  });

  it("lookup outage clears id and type without throwing", async () => {
    const r = await resolveSessionOwnerFields(
      { owner: "old@x.com" },
      { owner: "a@x.com" },
      async () => {
        throw new Error("down");
      },
    );
    expect(r.ownerId).toBeNull();
    expect(r.ownerType).toBeNull();
  });

  it("no lookup configured clears id and type", async () => {
    const r = await resolveSessionOwnerFields(
      { owner: "old@x.com" },
      { owner: "a@x.com" },
      undefined,
    );
    expect(r.ownerId).toBeNull();
  });

  it("patch without owner or ownerId leaves principal untouched", async () => {
    const r = await resolveSessionOwnerFields(
      { owner: "a@x.com" },
      { ownerType: "user" },
      found,
    );
    expect(r).toEqual({ ownerType: "user" });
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
