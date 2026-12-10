/**
 * Runtime parity: the admin form's custom-cron id rule must match task-store's
 * isValidCronId (the id is embedded in every task id the cron files).
 */

import { describe, expect, it } from "bun:test";
import { CRON_ID_RE } from "@shipwright/admin/coding/system-cron-form";
import { isValidCronId } from "./system-cron-template.ts";

describe("admin custom-cron id rule parity", () => {
  it("accepts and rejects the same ids as isValidCronId", () => {
    for (const id of [
      "a",
      "0",
      "weekly-audit",
      "a-",
      "x".repeat(63),
      "x".repeat(64),
      "",
      "-a",
      "A",
      "a_b",
      "a b",
      "a/b",
      "a.b",
      "é",
    ]) {
      expect(CRON_ID_RE.test(id)).toBe(isValidCronId(id));
    }
  });
});
