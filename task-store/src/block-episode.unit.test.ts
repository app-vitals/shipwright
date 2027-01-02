/**
 * task-store/src/block-episode.unit.test.ts
 *
 * Truth table for the pure episodeAction (pipeline-friction 1.2).
 */

import { describe, expect, it } from "bun:test";
import {
  blockWrite,
  episodeAction,
  isBlocked,
  openingReason,
  reasonSourceFor,
  resolveBlockReasonRequired,
} from "./block-episode.ts";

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
  it("a write that moves a blocked task into merged / cancelled closes with that status", () => {
    expect(
      episodeAction(task("blocked"), task("merged"), "update", "a@b.co"),
    ).toEqual({ action: "close", endedBy: "merged" });
    expect(
      episodeAction(task("blocked"), task("cancelled"), "update", "system"),
    ).toEqual({ action: "close", endedBy: "cancelled" });
  });
  it("unblock closes as human even when the task returns to a terminal status", () => {
    for (const status of ["merged", "cancelled"]) {
      expect(
        episodeAction(task("blocked"), task(status), "unblock", "system"),
      ).toEqual({ action: "close", endedBy: "human" });
    }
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
  it("a write that moves a blocked PR into merged or closed closes, flag left set or not", () => {
    expect(
      episodeAction(pr(true), pr(true, null, "merged"), "complete", "a"),
    ).toEqual({ action: "close", endedBy: "merged" });
    expect(
      episodeAction(pr(true), pr(false, null, "closed"), "update", "system"),
    ).toEqual({ action: "close", endedBy: "cancelled" });
  });
  it("a write that leaves an already-terminal PR blocked does nothing", () => {
    for (const state of ["merged", "closed"]) {
      expect(
        episodeAction(
          pr(true, "a", state),
          pr(true, "a", state),
          "update",
          "system",
        ),
      ).toEqual({ action: "nothing" });
    }
  });
  it("clearing the block of an already-terminal PR closes with that state", () => {
    expect(
      episodeAction(
        pr(true, "a", "merged"),
        pr(false, null, "merged"),
        "update",
        "a@b.co",
      ),
    ).toEqual({ action: "close", endedBy: "merged" });
  });
  it("unblock of a PR blocked after merge closes as human", () => {
    expect(
      episodeAction(
        pr(true, "a", "merged"),
        pr(false, null, "merged"),
        "unblock",
        "system",
      ),
    ).toEqual({ action: "close", endedBy: "human" });
  });
  it("blocking an already-merged PR opens", () => {
    expect(
      episodeAction(
        pr(false, null, "merged"),
        pr(true, "x", "merged"),
        "update",
        "system",
      ),
    ).toEqual({ action: "open" });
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

describe("the opening reason is only what the write set", () => {
  const stored = { blockedReason: "old text", blockedReasonCode: "gate" };

  it("blockWrite reads which block fields a write carries", () => {
    expect(blockWrite({ status: "blocked" })).toEqual({
      reason: false,
      reasonCode: false,
    });
    expect(blockWrite({ blockedReason: "x" })).toEqual({
      reason: true,
      reasonCode: false,
    });
    expect(
      blockWrite({ blockedReason: null, blockedReasonCode: null }),
    ).toEqual({ reason: true, reasonCode: true });
  });
  it("leftover text and code are dropped", () => {
    expect(openingReason(stored, blockWrite({}))).toEqual({
      reasonText: null,
      reasonCode: null,
    });
  });
  it("written fields are kept, each on its own", () => {
    expect(openingReason(stored, { reason: true, reasonCode: false })).toEqual({
      reasonText: "old text",
      reasonCode: null,
    });
    expect(openingReason(stored, { reason: false, reasonCode: true })).toEqual({
      reasonText: null,
      reasonCode: "gate",
    });
  });
});

describe("reasonSourceFor", () => {
  it("is sent when the entering write set a code, whatever the text", () => {
    expect(reasonSourceFor(null, "needs_decision")).toBe("sent");
    expect(reasonSourceFor("pr_creation_failed", "brand_new_code")).toBe(
      "sent",
    );
  });

  it("is parsed when the code comes from the text", () => {
    expect(reasonSourceFor("pr_creation_failed", null)).toBe("parsed");
    expect(reasonSourceFor("pr_creation_failed", "  ")).toBe("parsed");
  });

  it("is missing for blank text or text that matches nothing", () => {
    expect(reasonSourceFor(null, null)).toBe("missing");
    expect(reasonSourceFor("   ", null)).toBe("missing");
    expect(reasonSourceFor("the widget is purple", null)).toBe("missing");
  });
});

describe("resolveBlockReasonRequired", () => {
  const resolve = (raw: string | undefined) => {
    const warnings: string[] = [];
    const mode = resolveBlockReasonRequired(raw, (m) => warnings.push(m));
    return { mode, warnings };
  };

  it("is report when unset or blank, without a warning", () => {
    for (const raw of [undefined, "", "  "]) {
      expect(resolve(raw)).toEqual({ mode: "report", warnings: [] });
    }
  });

  it("accepts off and report, ignoring case and spaces", () => {
    expect(resolve("off")).toEqual({ mode: "off", warnings: [] });
    expect(resolve(" Report ")).toEqual({ mode: "report", warnings: [] });
    expect(resolve("OFF")).toEqual({ mode: "off", warnings: [] });
  });

  it("warns and falls back to report for anything else, enforce included", () => {
    for (const raw of ["enforce", "false", "on"]) {
      const { mode, warnings } = resolve(raw);
      expect(mode).toBe("report");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("SHIPWRIGHT_BLOCK_REASON_REQUIRED");
      expect(warnings[0]).toContain(raw);
    }
  });
});
