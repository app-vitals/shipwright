/**
 * Minimal strict HS256 JWT on node:crypto. Header must be exactly
 * {alg:"HS256"}; any other alg (including "none") is rejected. Signature is
 * compared in constant time. Failures throw OAuthError with a fixed message
 * that never contains token text or claims.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export class OAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OAuthError";
  }
}

export interface ClockOptions {
  /** Injectable clock, epoch milliseconds. */
  now?: () => number;
}

const B64U = /^[A-Za-z0-9_-]+$/;

function mac(key: Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

export function signJwt(key: Buffer, payload: Record<string, unknown>): string {
  const head = `${Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
  return `${head}.${mac(key, head).toString("base64url")}`;
}

/** Verify signature, alg and exp; returns the payload. */
export function verifyJwt(
  key: Buffer,
  token: string,
  now: () => number = Date.now,
): Record<string, unknown> {
  const invalid = () => new OAuthError("invalid token");
  if (typeof token !== "string") throw invalid();
  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every((p) => B64U.test(p))) throw invalid();
  const [h, p, s] = parts as [string, string, string];

  const given = Buffer.from(s, "base64url");
  const expected = mac(key, `${h}.${p}`);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw invalid();
  }

  let header: unknown;
  let payload: unknown;
  try {
    header = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
    payload = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
  } catch {
    throw invalid();
  }
  if (
    typeof header !== "object" ||
    header === null ||
    (header as { alg?: unknown }).alg !== "HS256" ||
    "crit" in header
  ) {
    throw invalid();
  }
  if (typeof payload !== "object" || payload === null) throw invalid();
  const exp = (payload as { exp?: unknown }).exp;
  if (typeof exp !== "number" || !Number.isFinite(exp)) throw invalid();
  if (Math.floor(now() / 1000) >= exp) throw new OAuthError("token expired");
  return payload as Record<string, unknown>;
}
