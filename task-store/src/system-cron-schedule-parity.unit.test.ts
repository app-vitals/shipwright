/**
 * Runtime parity: the service's schedule check must accept and reject exactly
 * what the admin scheduler's parseCronSchedule does, so a definition the
 * service stores is always one the scheduler can evaluate.
 */

import { describe, expect, it } from "bun:test";
import { parseCronSchedule } from "@shipwright/admin/coding/system-cron-schedule";
import { assertValidCronSchedule } from "./system-cron-schedule.ts";

describe("system-cron schedule parity with the admin scheduler", () => {
  it("accepts and rejects the same expressions", () => {
    for (const expr of [
      "0 9 * * 1",
      "*/15 * * * *",
      "0 9 1,15 JAN-MAR MON-FRI",
      "30 6 * * 7",
      "5/10 * * * *",
      "99 * * * *",
      "* * * *",
      "* * * * * *",
      "a b c d e",
      "*/0 * * * *",
      "5-1 * * * *",
      "* 24 * * *",
      "* * 0 * *",
      "* * * 13 *",
      "* * * * 8",
      "1-2-3 * * * *",
      ",1 * * * *",
      "",
      "   ",
    ]) {
      const admin = (() => {
        try {
          parseCronSchedule(expr);
          return null;
        } catch (e) {
          return (e as Error).message;
        }
      })();
      const store = (() => {
        try {
          assertValidCronSchedule(expr);
          return null;
        } catch (e) {
          return (e as Error).message;
        }
      })();
      expect(store).toBe(admin);
    }
  });
});
