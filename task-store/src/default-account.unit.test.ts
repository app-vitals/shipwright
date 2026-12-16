import { describe, expect, it } from "bun:test";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";

describe("DEFAULT_ACCOUNT_ID", () => {
  it("is the literal 'default' that rows written before the 7.3 default drop carry", () => {
    expect(DEFAULT_ACCOUNT_ID).toBe("default");
  });
});
