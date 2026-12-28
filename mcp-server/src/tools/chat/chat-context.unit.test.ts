import { describe, expect, it } from "bun:test";
import { fakeTime } from "../../testing.ts";
import {
  ChatClient,
  type ChatClientConfig,
} from "../../upstream/chat-client.ts";
import { chatClientFor } from "./chat-context.ts";

const PERSON = { email: "a@example.com" };
const REF = { agentId: "agent-1", threadId: "thread-1", messageId: "msg-1" };

// Every endpoint gets its own base URL so the module-wide cache never hands a
// client from one test to another.
let n = 0;
const endpoint = () => ({
  baseUrl: `http://admin-${++n}.test`,
  token: "chat-key",
});

/** A chat admin whose message never gets a reply. */
const waitingFetch = (async () =>
  Response.json({
    message: { id: "msg-1", state: { state: "working", phase: "thinking" } },
    reply: null,
  })) as unknown as typeof fetch;

describe("chatClientFor", () => {
  it("is undefined when chat is not configured", () => {
    expect(chatClientFor(undefined, { maxWaitSeconds: 5 })).toBeUndefined();
  });

  it("the configured maximum wait reaches the client", async () => {
    const time = fakeTime();
    const slept: number[] = [];
    const configs: ChatClientConfig[] = [];
    const client = chatClientFor(endpoint(), { maxWaitSeconds: 5 }, (c) => {
      configs.push(c);
      return new ChatClient({
        ...c,
        fetchImpl: waitingFetch,
        now: time.now,
        sleep: async (ms) => {
          slept.push(ms);
          await time.sleep(ms);
        },
      });
    });
    expect(configs).toEqual([
      expect.objectContaining({ key: "chat-key", maxWaitSeconds: 5 }),
    ]);
    await client?.waitForReply(PERSON, REF, 20);
    expect(slept.reduce((a, b) => a + b, 0)).toBe(5000);
  });

  it("the configured maximum file size reaches the client, one client per value", () => {
    const ep = endpoint();
    const a = chatClientFor(ep, { maxFileBytes: 5 });
    expect(a?.maxFileBytes).toBe(5);
    const b = chatClientFor(ep, { maxFileBytes: 6 });
    expect(b?.maxFileBytes).toBe(6);
    expect(chatClientFor(ep, {})?.maxFileBytes).toBe(1_048_576);
  });

  it("shares one client per endpoint and maximum wait", () => {
    const ep = endpoint();
    const made: ChatClientConfig[] = [];
    const create = (c: ChatClientConfig) => {
      made.push(c);
      return new ChatClient(c);
    };
    const a = chatClientFor(ep, { maxWaitSeconds: 5 }, create);
    expect(chatClientFor(ep, { maxWaitSeconds: 5 }, create)).toBe(a);
    const b = chatClientFor(ep, { maxWaitSeconds: 10 }, create);
    expect(b).not.toBe(a);
    const c = chatClientFor(ep, {}, create);
    expect(c).not.toBe(a);
    expect(c).not.toBe(b);
    expect(made.map((m) => m.maxWaitSeconds)).toEqual([5, 10, undefined]);
    expect(chatClientFor({ ...ep, token: "other" }, {}, create)).not.toBe(c);
  });
});
