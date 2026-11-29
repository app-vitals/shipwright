import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { deriveCronSession } from "./cron-session.ts";

const base = {
  originKind: "cron",
  originRef: "error-patrol",
  repo: "app-vitals/shipwright",
};

describe("deriveCronSession", () => {
  let warn: ReturnType<typeof spyOn>;
  beforeEach(() => {
    warn = spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  it("derives {originRef}-{repo-slug} for cron origin", () => {
    expect(deriveCronSession(base)).toBe("error-patrol-shipwright");
  });
  it("lowercases the whole slug", () => {
    expect(
      deriveCronSession({ ...base, originRef: "Error-Patrol", repo: "a/Ship" }),
    ).toBe("error-patrol-ship");
  });
  it("derives when session is blank/null", () => {
    expect(deriveCronSession({ ...base, session: "  " })).toBe(
      "error-patrol-shipwright",
    );
    expect(deriveCronSession({ ...base, session: null })).toBe(
      "error-patrol-shipwright",
    );
  });
  it("keeps an explicit session (returns null)", () => {
    expect(deriveCronSession({ ...base, session: "mine" })).toBeNull();
  });
  it("returns null for non-cron origin", () => {
    expect(deriveCronSession({ ...base, originKind: "document" })).toBeNull();
    expect(deriveCronSession({ ...base, originKind: null })).toBeNull();
  });
  it("returns null for blank originRef or repo", () => {
    expect(deriveCronSession({ ...base, originRef: "" })).toBeNull();
    expect(deriveCronSession({ ...base, originRef: null })).toBeNull();
    expect(deriveCronSession({ ...base, repo: "" })).toBeNull();
    expect(deriveCronSession({ ...base, repo: null })).toBeNull();
  });
  it("returns null and warns on an invalid slug", () => {
    expect(deriveCronSession({ ...base, originRef: "9 bad/ref" })).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
