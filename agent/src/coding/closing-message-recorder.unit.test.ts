import { describe, expect, mock, test } from "bun:test";
import { scrubSecrets } from "./check-helpers.ts";
import {
  CLOSING_MESSAGE_CAP,
  CLOSING_MESSAGE_TRUNCATION_MARKER,
  capClosingMessage,
  createClosingMessageRecorder,
} from "./closing-message-recorder.ts";

describe("scrubSecrets", () => {
  test("masks tokens and credentials", () => {
    const out = scrubSecrets("key ghp_abcdefghijklmnop and password=hunter2");
    expect(out).not.toContain("ghp_abcdefghijklmnop");
    expect(out).not.toContain("hunter2");
  });
});

describe("capClosingMessage", () => {
  test("short message passes through unmarked", () => {
    expect(capClosingMessage("all done")).toBe("all done");
  });
  test("long message is truncated and marked", () => {
    const out = capClosingMessage("a".repeat(CLOSING_MESSAGE_CAP + 500));
    expect(out).toBe(
      "a".repeat(CLOSING_MESSAGE_CAP) + CLOSING_MESSAGE_TRUNCATION_MARKER,
    );
  });
  test("secrets are scrubbed", () => {
    expect(capClosingMessage("token ghp_abcdefghijklmnop")).not.toContain(
      "ghp_abcdefghijklmnop",
    );
  });
  test("a secret straddling the cap is masked, not half-kept", () => {
    const secret = `ghp_${"Z".repeat(40)}`;
    const text = `${"a".repeat(CLOSING_MESSAGE_CAP - 20)} ${secret}`;
    const out = capClosingMessage(text);
    expect(out).not.toContain("ghp_Z");
    expect(out).toContain("[Filtered]");
  });
});

describe("createClosingMessageRecorder", () => {
  const base = {
    phase: "dev-task",
    itemType: "task" as const,
    recordId: "t1",
    runId: "r1",
    message: "finished",
  };
  test("posts runId, phase and capped message", async () => {
    const post = mock(async () => ({}));
    await createClosingMessageRecorder({ postClosingMessage: post })(base);
    expect(post).toHaveBeenCalledWith(
      { kind: "task", id: "t1" },
      { runId: "r1", phase: "dev-task", message: "finished" },
    );
  });
  test("maps pr items to kind pr", async () => {
    const post = mock(async (_t: unknown, _b: unknown) => ({}));
    await createClosingMessageRecorder({ postClosingMessage: post })({
      ...base,
      phase: "patch",
      itemType: "pr",
    });
    expect(post.mock.calls[0]?.[0]).toEqual({ kind: "pr", id: "t1" });
  });
  test("no post for empty message, missing runId or other phases", async () => {
    const post = mock(async () => ({}));
    const rec = createClosingMessageRecorder({ postClosingMessage: post });
    await rec({ ...base, message: "  \n" });
    await rec({ ...base, message: undefined });
    await rec({ ...base, runId: undefined });
    await rec({ ...base, phase: "merge" });
    expect(post).not.toHaveBeenCalled();
  });
  test("post error is logged and swallowed", async () => {
    const warn = console.warn;
    const warned: string[] = [];
    console.warn = (m: string) => warned.push(m);
    try {
      await createClosingMessageRecorder({
        postClosingMessage: async () => {
          throw new Error("boom");
        },
      })(base);
    } finally {
      console.warn = warn;
    }
    expect(warned[0]).toContain("[closing-message]");
  });
});
