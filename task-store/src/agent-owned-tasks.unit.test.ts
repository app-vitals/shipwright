import { describe, expect, it } from "bun:test";
import { stampAgentOwner } from "./routes/tasks.ts";

describe("stampAgentOwner (ACM-3.4)", () => {
  it("stamps agent principal for skill and cron origins", () => {
    for (const originKind of ["skill", "cron"]) {
      const t: Record<string, unknown> = { originKind };
      stampAgentOwner(t, "ag_1");
      expect(t).toMatchObject({ ownerId: "ag_1", ownerType: "agent" });
    }
  });

  it("leaves admin, human and unprovenanced creates alone", () => {
    const cases: [Record<string, unknown>, string | null][] = [
      [{ originKind: "skill" }, null],
      [{ originKind: "human" }, "ag_1"],
      [{ originKind: "document" }, "ag_1"],
      [{}, "ag_1"],
    ];
    for (const [t, id] of cases) {
      stampAgentOwner(t, id);
      expect(t.ownerId).toBeUndefined();
    }
  });

  it("never overrides an explicit owner", () => {
    const t: Record<string, unknown> = {
      originKind: "skill",
      ownerId: "m1",
      ownerType: "user",
    };
    stampAgentOwner(t, "ag_1");
    expect(t).toMatchObject({ ownerId: "m1", ownerType: "user" });
    const e: Record<string, unknown> = {
      originKind: "cron",
      owner: "a@b.co",
    };
    stampAgentOwner(e, "ag_1");
    expect(e.ownerId).toBeUndefined();
  });
});
