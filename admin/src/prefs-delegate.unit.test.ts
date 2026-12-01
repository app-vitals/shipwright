import { describe, expect, it } from "bun:test";
import {
  LEGACY_PREFS_DELEGATE,
  PREFS_DELEGATE,
  prefsDelegate,
} from "./prefs-delegate.ts";

describe("prefsDelegate", () => {
  it("returns the legacy delegate when only userNotificationPrefs exists", () => {
    const legacy = { findMany: async () => ["legacy"] };
    const client = { [LEGACY_PREFS_DELEGATE]: legacy };
    expect(prefsDelegate(client)).toBe(legacy as never);
  });

  it("returns the renamed delegate when userPrefs exists", () => {
    const renamed = { findMany: async () => ["renamed"] };
    const client = { [PREFS_DELEGATE]: renamed };
    expect(prefsDelegate(client)).toBe(renamed as never);
  });

  it("prefers the renamed delegate when both exist", () => {
    const renamed = { findMany: async () => [] };
    const legacy = { findMany: async () => [] };
    const client = {
      [PREFS_DELEGATE]: renamed,
      [LEGACY_PREFS_DELEGATE]: legacy,
    };
    expect(prefsDelegate(client)).toBe(renamed as never);
  });

  it("forwards calls with the same shape for either name", async () => {
    const calls: unknown[] = [];
    const delegate = {
      findMany: async (args: unknown) => {
        calls.push(args);
        return [];
      },
    };
    for (const name of [LEGACY_PREFS_DELEGATE, PREFS_DELEGATE]) {
      await prefsDelegate({ [name]: delegate }).findMany({
        where: { memberId: "m1" },
      });
    }
    expect(calls).toEqual([
      { where: { memberId: "m1" } },
      { where: { memberId: "m1" } },
    ]);
  });
});
