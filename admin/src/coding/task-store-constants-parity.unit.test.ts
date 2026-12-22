import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_ACCOUNT_ID } from "./system-cron-stranded.ts";

// admin cannot import task-store, so read its authoritative source as text.
const tsSrc = (file: string) =>
  readFileSync(join(import.meta.dir, "../../../task-store/src", file), "utf8");

describe("admin copies of task-store constants", () => {
  it("DEFAULT_ACCOUNT_ID equals task-store's", () => {
    const m = /DEFAULT_ACCOUNT_ID = "([^"]+)"/.exec(
      tsSrc("default-account.ts"),
    );
    expect(DEFAULT_ACCOUNT_ID).toBe(m?.[1] ?? "");
  });
});
