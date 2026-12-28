/**
 * Smoke coverage for sending one inline file with chat_send, against the
 * stateful fake admin chat API: the file is stored on the message on both the
 * new-thread and existing-thread paths, a file over the configured size is
 * refused before any upstream request. The HTTP transport's body limit for a
 * large file is covered in http-transport.smoke.test.ts.
 */

import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DEFAULT_CHAT_MAX_FILE_BYTES } from "../../config.ts";
import { createMcpServer } from "../../mcp-server.ts";
import { fakeChatAdmin } from "../../testing.ts";
import { chatRegistry } from "./chat-registry.ts";

const USER = { kind: "user", email: "a@example.com", chat: true } as const;

const NEW_THREAD = {
  agentId: "agent-1",
  title: "Spec review",
  text: "Please read the attached file.",
  clientRequestId: "req-1",
  wait: 0,
};

const base64 = (text: string) => Buffer.from(text).toString("base64");

function setup(maxFileBytes?: number) {
  const admin = fakeChatAdmin({
    now: () => 1_000_000,
    replyAfterMs: null,
    client: maxFileBytes === undefined ? {} : { maxFileBytes },
  });
  const server = createMcpServer({
    tools: [],
    chat: admin.chat,
    chatTools: chatRegistry,
    identity: USER,
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const ready = Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  const call = async (args: Record<string, unknown>) => {
    await ready;
    const r = await client.callTool({ name: "chat_send", arguments: args });
    const text = (r.content as { text: string }[]).map((c) => c.text).join("");
    return {
      isError: r.isError === true,
      text,
      json: () => JSON.parse(text) as Record<string, string>,
    };
  };
  return { admin, call };
}

const stored = (admin: ReturnType<typeof setup>["admin"], id: string) => ({
  attachment: admin.messages.get(id)?.attachment,
  content: new TextDecoder().decode(admin.attachments.get(id)),
});

describe("chat_send with an inline file", () => {
  it("stores a text file on the first message of a new thread", async () => {
    const { admin, call } = setup();
    const file = { name: "spec.md", text: "# Spec" };
    const out = (await call({ ...NEW_THREAD, file })).json();
    expect(admin.calls[0]?.body).toEqual({
      title: "Spec review",
      text: "Please read the attached file.",
      clientRequestId: "req-1",
      file,
    });
    expect(stored(admin, out.messageId as string)).toEqual({
      attachment: { filename: "spec.md", size: 6 },
      content: "# Spec",
    });
  });

  it("stores a base64 file on a message in an existing thread", async () => {
    const { admin, call } = setup();
    const { threadId } = admin.seedThread(["hello"]);
    const file = { name: "data.json", contentBase64: base64('{"a":1}') };
    const out = (
      await call({
        agentId: "agent-1",
        threadId,
        text: "Here is the data.",
        clientRequestId: "req-2",
        wait: 0,
        file,
      })
    ).json();
    expect(admin.calls[0]?.body).toEqual({
      text: "Here is the data.",
      clientRequestId: "req-2",
      file,
    });
    expect(stored(admin, out.messageId as string)).toEqual({
      attachment: { filename: "data.json", size: 7 },
      content: '{"a":1}',
    });
  });

  it("leaves name and exactly-one-of rules to the admin", async () => {
    const { call } = setup();
    const r = await call({ ...NEW_THREAD, file: { name: "spec.md" } });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("file needs exactly one of text or contentBase64");
  });

  it("accepts a file of exactly the limit, by its decoded size", async () => {
    for (const content of [
      { text: "é".repeat(5) },
      { contentBase64: base64("x".repeat(10)) },
    ]) {
      const { call } = setup(10);
      const r = await call({
        ...NEW_THREAD,
        file: { name: "a.txt", ...content },
      });
      expect(r.isError).toBe(false);
    }
  });

  const oversize: [string, Record<string, string>][] = [
    // 6 characters, 11 UTF-8 bytes.
    ["text", { text: `${"é".repeat(5)}x` }],
    ["base64", { contentBase64: base64("x".repeat(11)) }],
    [
      "text beside valid base64",
      { text: "x".repeat(11), contentBase64: base64("x") },
    ],
  ];
  for (const [label, content] of oversize) {
    it(`refuses an oversize file (${label}) on both paths with nothing sent`, async () => {
      const { admin, call } = setup(10);
      const file = { name: "a.txt", ...content };
      const { title: _title, ...rest } = NEW_THREAD;
      for (const args of [
        { ...NEW_THREAD, file },
        { ...rest, threadId: "thread-1", file },
      ]) {
        const r = await call(args);
        expect(r.isError).toBe(true);
        expect(r.text).toBe(
          "The file is too large: 11 bytes received, the limit is 10 bytes. Nothing was sent.",
        );
      }
      expect(admin.calls).toEqual([]);
      expect(admin.messages.size).toBe(0);
    });
  }

  it("refuses a file over the default limit of 1 MB", async () => {
    const { admin, call } = setup();
    const r = await call({
      ...NEW_THREAD,
      file: {
        name: "big.log",
        text: "x".repeat(DEFAULT_CHAT_MAX_FILE_BYTES + 1),
      },
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("1048577 bytes received");
    expect(r.text).toContain("the limit is 1048576 bytes");
    expect(admin.calls).toEqual([]);
  });
});
