/**
 * task-store/src/block-episode.unit.test.ts
 *
 * Truth table for the pure episodeAction (pipeline-friction 1.2).
 */

import { describe, expect, it } from "bun:test";
import { episodeAction, isBlocked } from "./block-episode.ts";

const task = (status: string, blockedReason: string | null = null) => ({
  status,
  blockedReason,
});
const pr = (
  blocked: boolean,
  blockedReason: string | null = null,
  state = "open",
) => ({
  blocked,
  blockedReason,
  state,
});

describe("isBlocked", () => {
  it("task: blocked only when status is blocked", () => {
    expect(isBlocked(task("blocked"))).toBe(true);
    expect(isBlocked(task("pending"))).toBe(false);
    expect(isBlocked(null)).toBe(false);
  });
  it("PR: blocked only when the boolean is true", () => {
    expect(isBlocked(pr(true))).toBe(true);
    expect(isBlocked(pr(false))).toBe(false);
  });
});

describe("episodeAction: tasks", () => {
  it("pending -> blocked opens", () => {
    expect(
      episodeAction(task("pending"), task("blocked", "x"), "update", "system"),
    ).toEqual({
      action: "open",
    });
  });
  it("create already blocked opens; create unblocked does nothing", () => {
    expect(episodeAction(null, task("blocked", "x"), "create", null)).toEqual({
      action: "open",
    });
    expect(episodeAction(null, task("pending"), "create", null)).toEqual({
      action: "nothing",
    });
  });
  it("blocked -> pending by unblock closes as human", () => {
    expect(
      episodeAction(
        task("blocked"),
        task("pending"),
        "unblock",
        "dev@example.com",
      ),
    ).toEqual({
      action: "close",
      endedBy: "human",
    });
  });
  it("blocked -> pending by an email actor on update closes as human", () => {
    expect(
      episodeAction(
        task("blocked"),
        task("pending"),
        "update",
        "dev@example.com",
      ),
    ).toEqual({ action: "close", endedBy: "human" });
  });
  it("blocked -> pending by system, reaper, or agent closes as auto", () => {
    for (const [method, actor] of [
      ["update", "system"],
      ["reap", null],
      ["claim", "agent-1"],
    ] as const) {
      expect(
        episodeAction(task("blocked"), task("pending"), method, actor),
      ).toEqual({
        action: "close",
        endedBy: "auto",
      });
    }
  });
  it("blocked -> merged / cancelled closes with the terminal status, whatever the actor", () => {
    expect(
      episodeAction(task("blocked"), task("merged"), "unblock", "a@b.co"),
    ).toEqual({
      action: "close",
      endedBy: "merged",
    });
    expect(
      episodeAction(task("blocked"), task("cancelled"), "update", "system"),
    ).toEqual({
      action: "close",
      endedBy: "cancelled",
    });
  });
  it("block -> clear -> block opens, closes, opens again", () => {
    const a = task("pending");
    const b = task("blocked", "r");
    expect(episodeAction(a, b, "update", "system").action).toBe("open");
    expect(episodeAction(b, a, "update", "system").action).toBe("close");
    expect(episodeAction(a, b, "update", "system").action).toBe("open");
  });
  it("reason text change while still blocked does nothing", () => {
    expect(
      episodeAction(
        task("blocked", "old"),
        task("blocked", "new"),
        "update",
        "system",
      ),
    ).toEqual({ action: "nothing" });
  });
  it("unblocked -> unblocked does nothing", () => {
    expect(
      episodeAction(task("pending"), task("in_progress"), "claim", "a"),
    ).toEqual({
      action: "nothing",
    });
  });
});

describe("episodeAction: PRs", () => {
  it("blocked false -> true opens", () => {
    expect(
      episodeAction(pr(false), pr(true, "x"), "recordSkip", "system"),
    ).toEqual({
      action: "open",
    });
  });
  it("true -> false closes by actor and method", () => {
    expect(
      episodeAction(pr(true), pr(false), "unblock", "dev@example.com"),
    ).toEqual({
      action: "close",
      endedBy: "human",
    });
    expect(episodeAction(pr(true), pr(false), "patch", "agent-1")).toEqual({
      action: "close",
      endedBy: "auto",
    });
  });
  it("merged or closed while still flagged blocked closes", () => {
    expect(
      episodeAction(pr(true), pr(true, null, "merged"), "complete", "a"),
    ).toEqual({
      action: "close",
      endedBy: "merged",
    });
    expect(
      episodeAction(pr(true), pr(false, null, "closed"), "update", "system"),
    ).toEqual({
      action: "close",
      endedBy: "cancelled",
    });
  });
  it("block -> clear -> block opens two episodes", () => {
    const a = pr(false);
    const b = pr(true, "r");
    expect(episodeAction(a, b, "update", "system").action).toBe("open");
    expect(episodeAction(b, a, "update", "system").action).toBe("close");
    expect(episodeAction(a, b, "update", "system").action).toBe("open");
  });
  it("reason text change while blocked does nothing", () => {
    expect(
      episodeAction(pr(true, "a"), pr(true, "b"), "update", "system"),
    ).toEqual({
      action: "nothing",
    });
  });
  it("create with blocked true opens", () => {
    expect(episodeAction(null, pr(true, "x"), "create", null)).toEqual({
      action: "open",
    });
  });
});
