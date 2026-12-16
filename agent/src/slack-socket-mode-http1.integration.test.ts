/**
 * runtime/slack-socket-mode-http1.integration.test.ts
 *
 * Regression coverage for agents that could not open their Slack Socket Mode
 * connection once Slack's WebSocket endpoint began negotiating HTTP/2.
 *
 * The root `overrides` entry forces undici 8, while @slack/socket-mode 3.x
 * targets undici 7. undici 8 offers `h2` in TLS ALPN by default, so a server
 * that supports it picks HTTP/2. Slack's endpoint does not support WebSockets
 * over HTTP/2 (RFC 8441 extended CONNECT), so the handshake fails with
 * "Extended CONNECT protocol not supported by server". The custom connector in
 * SlackWebSocket's buildDefaultDispatcher() also defeats undici's own fallback
 * to HTTP/1.1, so every retry failed the same way.
 *
 * patches/@slack%2Fsocket-mode@3.0.1.patch makes that connector offer only
 * HTTP/1.1. This test drives the real, patched SlackWebSocket against a local
 * TLS server that prefers h2, as Slack's does, and checks the connection opens.
 *
 * The client runs in a child process so that trusting the throwaway
 * certificate (NODE_TLS_REJECT_UNAUTHORIZED) never leaks into other suites.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type TLSSocket } from "node:tls";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const CLIENT_SCRIPT = `
const { EventEmitter } = require("node:events");
const swPath = require.resolve("@slack/socket-mode/dist/src/SlackWebSocket.js", {
  paths: [require.resolve("@slack/bolt")],
});
const { SlackWebSocket } = require(swPath);
const noop = () => {};
const finish = (result) => { console.log(result); process.exit(0); };
const client = new EventEmitter();
client.on("error", () => finish("error"));
client.on("ws_message", (data) => finish("message:" + data));
new SlackWebSocket({
  url: process.env.TEST_WS_URL,
  client,
  logger: { getLevel: () => "info", debug: noop, info: noop, warn: noop, error: noop },
}).connect();
setTimeout(() => finish("timeout"), 8000);
`;

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "slack-http1-"));
  const res = Bun.spawnSync([
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=localhost",
    "-keyout",
    join(dir, "key.pem"),
    "-out",
    join(dir, "cert.pem"),
  ]);
  if (res.exitCode !== 0) {
    throw new Error(`openssl failed: ${res.stderr.toString()}`);
  }
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Answers an HTTP/1.1 WebSocket upgrade, then sends one "hello" text frame. */
function acceptUpgrade(socket: TLSSocket): void {
  let request = "";
  socket.on("data", (chunk) => {
    if (request.includes("\r\n\r\n")) return;
    request += chunk.toString("latin1");
    if (!request.includes("\r\n\r\n")) return;
    const key = /sec-websocket-key: *(\S+)/i.exec(request)?.[1] ?? "";
    const accept = createHash("sha1")
      .update(key + WS_GUID)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const payload = Buffer.from("hello");
    socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
  });
}

describe("@slack/socket-mode SlackWebSocket — server that prefers HTTP/2", () => {
  test("negotiates HTTP/1.1 and opens the connection", async () => {
    const negotiated: (string | false | null)[] = [];
    const server = createServer(
      {
        key: readFileSync(join(dir, "key.pem")),
        cert: readFileSync(join(dir, "cert.pem")),
        ALPNProtocols: ["h2", "http/1.1"],
      },
      (socket) => {
        negotiated.push(socket.alpnProtocol);
        socket.on("error", () => {});
        // No HTTP/2 WebSocket support, like Slack's endpoint.
        if (socket.alpnProtocol === "h2") socket.destroy();
        else acceptUpgrade(socket);
      },
    );
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as AddressInfo;

    try {
      const child = Bun.spawn([process.execPath, "-e", CLIENT_SCRIPT], {
        cwd: import.meta.dir,
        env: {
          ...process.env,
          NODE_TLS_REJECT_UNAUTHORIZED: "0",
          TEST_WS_URL: `wss://127.0.0.1:${port}/link/`,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const output = (await new Response(child.stdout).text()).trim();
      await child.exited;

      expect(output).toBe("message:hello");
      expect(negotiated).toEqual(["http/1.1"]);
    } finally {
      server.close();
    }
  }, 20_000);
});
