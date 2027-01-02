/**
 * Pure helpers over one matched value: is it worth filing, how is it grouped,
 * and how much of it may be shown. Nothing here logs or persists a value.
 * When unsure, a value is kept.
 */
import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";

export type DropReason =
  | "example"
  | "placeholder"
  | "masked"
  | "fixture"
  | "feature_name"
  | "bad_checksum"
  | "bad_private_key"
  | "bad_jwt"
  | "git_object";

/** The reason counted when the fields of one value have different ones. */
const REASON_ORDER: DropReason[] = [
  "example",
  "masked",
  "placeholder",
  "fixture",
];

/**
 * Shorter secrets show no characters and get no fingerprint. A private key
 * match is measured whole; see maskValue.
 */
export const MIN_MASKABLE_LENGTH = 16;

/** Vendor documentation values, assembled so no scanner flags this file. */
const EXAMPLE_VALUES = [
  ["AKIA", "IOSFODNN7", "EXAMPLE"],
  ["wJalrXUtnFEMI/K7MDENG/", "bPxRfiCY", "EXAMPLEKEY"],
].map((p) => p.join(""));
/** Signature of the jwt.io sample token. */
const EXAMPLE_JWT_SIGNATURE = [
  "SflKxwRJSMeKKF2QT4",
  "fwpMeJf36POk6yJV_adQssw5c",
].join("");

/** `<...>`, `${VAR}` or `{{...}}`. */
const TEMPLATE_PART = /<[^<>]+>|\$\{[A-Za-z_]\w*\}|\{\{[^{}]*\}\}/g;
/** Between the parts of a compound value such as `user:password`. */
const FIELD_SEPARATORS = /[\s:;,@&=?|"']+/;
const VARIABLE = /^\$([A-Z_][A-Z0-9_]*|[a-z_]+)$/;
/** Letters only in the middle, so `your-<real password>-here` is kept. */
const PLACEHOLDER_TEXT =
  /(?<![a-z0-9])(change[-_]?me|replace[-_]?me|your([-_][a-z]{1,12}){1,5}[-_]here)(?![a-z0-9])/gi;
/** Words that say nothing secret next to a placeholder or mask. */
const FILLER_WORDS = new Set(
  (
    "a access admin api auth client id key my name pass password please pw " +
    "root secret the this token user username value x " +
    "ant api03 ghp github live npm pat proj sk test xoxb " +
    "com hooks http https services slack"
  ).split(" "),
);
const MASK = /\*{3,}|•{3,}|…|\.{3,}|[xX]{8,}|redacted/gi;
/** Most characters a masked value may still show, as in `abcd…wxyz`. */
const MAX_UNMASKED = 12;
const FIXTURE_WORD = /(^|[^a-z])(fake|dummy|fixture|synthetic|mock)($|[^a-z])/i;
/** Digits only in short version-like segments (`1m`, `v2`), unlike a key's. */
const FEATURE_NAME = /^[a-z]+(-([a-z]+|v?\d{1,3}[a-z]?))*-\d{4}-?\d{2}-?\d{2}$/;
const SEQUENCE_LENGTH = 10;

export function isBrokerPlaceholder(value: string): boolean {
  return /^broker-managed(:[\w.-]+)?$/.test(value);
}

/** A matched value without JSON escapes, whitespace or PEM armor lines. */
export function normalizeValue(value: string): string {
  return value
    .replace(/\\+\//g, "/")
    .replace(/\\+[nrt"']/g, "")
    .replace(/-----(BEGIN|END)[A-Z0-9 ]*-----/g, "")
    .replace(/\s+/g, "");
}

/** The token without its type prefix is one or two characters repeated. */
function lowVariety(value: string): boolean {
  const body = value
    .replace(/^(AKIA|ASIA|AIza)/, "")
    .replace(/^([A-Za-z]{1,8}\d{0,2}[_-]){1,3}/, "");
  return [value, body].some((v) => v.length >= 8 && new Set(v).size <= 3);
}

/** An alphabet or digit run such as `abcdefghij` or `1234567890`. */
function hasSequence(value: string): boolean {
  const s = value.toLowerCase();
  let run = 1;
  for (let i = 1; i < s.length; i++) {
    const a = s[i - 1] as string;
    const b = s[i] as string;
    const next =
      (/[a-y0-8]/.test(a) && b.charCodeAt(0) === a.charCodeAt(0) + 1) ||
      (a === "9" && b === "0");
    run = next ? run + 1 : 1;
    if (run >= SEQUENCE_LENGTH) return true;
  }
  return false;
}

/** The words of `text` that could be part of a real credential. */
function tellingWords(text: string): string[] {
  return text
    .split(/[^\p{L}\p{N}!#$%^*+~]+/u)
    .filter((w) => w && !FILLER_WORDS.has(w.toLowerCase()) && !lowVariety(w));
}

/** Why one field is not a credential, or null when it may be one. */
function classifyField(field: string): DropReason | null {
  if (/EXAMPLE(KEY)?$/.test(field) || field.endsWith(EXAMPLE_JWT_SIGNATURE))
    return "example";
  const unmasked = field.replace(MASK, " ");
  if (
    unmasked !== field &&
    tellingWords(unmasked).join("").length <= MAX_UNMASKED
  )
    return "masked";
  const rest = field.replace(PLACEHOLDER_TEXT, " ");
  if (
    isBrokerPlaceholder(field) ||
    VARIABLE.test(field) ||
    lowVariety(field) ||
    (rest !== field && tellingWords(rest).length === 0)
  )
    return "placeholder";
  // These label the whole token (`ghp_fake_...`), so the rest may look random.
  if (FIXTURE_WORD.test(field) || hasSequence(field)) return "fixture";
  return null;
}

/**
 * Why a matched value is not a leaked key, or null to keep it. Every field must
 * be droppable: `changeme:<real password>` is kept.
 */
export function classify(
  value: string,
  { lineType }: { lineType?: string } = {},
): DropReason | null {
  const v = normalizeValue(value);
  if (EXAMPLE_VALUES.includes(v)) return "example";
  if (lineType === "api-request" && FEATURE_NAME.test(v)) return "feature_name";
  if (isBrokerPlaceholder(v)) return "placeholder";
  // Escapes and whitespace separate fields here instead of joining them.
  const text = value
    .replace(/\\+[nrt"']/g, " ")
    .replace(/-----(BEGIN|END)[A-Z0-9 ]*-----/g, " ");
  const withoutTemplates = text.replace(TEMPLATE_PART, " ");
  const reasons = new Set<DropReason>();
  if (withoutTemplates !== text) reasons.add("placeholder");
  for (const field of withoutTemplates.split(FIELD_SEPARATORS)) {
    const why = classifyField(field);
    if (why) reasons.add(why);
    else if (tellingWords(field).length > 0) return null;
  }
  return REASON_ORDER.find((r) => reasons.has(r)) ?? null;
}

/** Characters of one opaque token. No separator or quote of any format. */
const TOKEN = /^[\w.+/~!$*^-]+={0,2}$/;
const BASE64 = /^[\w+/-]+={0,2}$/;
/** An unwrapped base64 key of this length may contain slashes. */
const LONG_KEY_LENGTH = 40;
/** `user:password`, or a URL or `user:password@host` with one `@`. */
const PAIR = /^[^\s:;,@&=?#|"'/\\]*:([^:@]+)$/;
const USERINFO =
  /^(?:[a-z][a-z\d+.-]*:\/\/)?[^\s:;,@&=?#|"'/\\]*:([^:@/?#]+)@[^@]+$/i;
const PEM = /^-----BEGIN [^-]*-----([^-]*)-----END [^-]*-----$/;
/** A private key armor line, as the gitleaks `private-key` rule reads it. */
const PRIVATE_KEY_ARMOR =
  /-----(?:BEGIN|END)[ A-Z0-9_-]{0,100}?PRIVATE KEY(?: BLOCK)?-----/gi;
const PRIVATE_KEY_HEADER =
  /-----BEGIN[ A-Z0-9_-]{0,100}?PRIVATE KEY(?: BLOCK)?-----/i;
/** A URL with no userinfo, port or query, such as a webhook. */
const PLAIN_URL = /^https?:\/\/([^:@?#]+)$/i;

/** Base64 of readable text such as `user:password`, decoded. */
function decodedText(token: string): string | undefined {
  if (!BASE64.test(token)) return undefined;
  const text = Buffer.from(token, "base64").toString("utf8").trim();
  return text && !/[\uFFFD\p{Cc}]/u.test(text.replace(/\s/g, " "))
    ? text
    : undefined;
}

/** `text` when it is one token long enough to mask, else undefined. */
function maskableToken(text: string): string | undefined {
  if (!TOKEN.test(text)) return undefined;
  // `user/password` is measured by its last part, unlike a long base64 key.
  const isLongKey = text.length >= LONG_KEY_LENGTH && BASE64.test(text);
  const measured = isLongKey ? text : text.slice(text.lastIndexOf("/") + 1);
  if (measured.length < MIN_MASKABLE_LENGTH) return undefined;
  const decoded = decodedText(text);
  return decoded === undefined || maskableSecret(decoded) ? text : undefined;
}

/**
 * The secret inside a value, when it can be told apart from the text around it
 * and is long enough to mask. Any other compound value (connection strings,
 * query strings, JSON, several words) gives undefined.
 */
function maskableSecret(value: string): string | undefined {
  const text = value
    .replace(/\\+\//g, "/")
    .replace(/\\+[nrt"']/g, " ")
    .trim();
  if (PEM.test(text)) {
    const body = normalizeValue(text);
    return body.length >= MIN_MASKABLE_LENGTH ? body : undefined;
  }
  const url = PLAIN_URL.exec(text)?.[1];
  if (url) return maskableToken(url);
  const password = (USERINFO.exec(text) ?? PAIR.exec(text))?.[1];
  if (password === undefined) return maskableToken(text);
  // A slash may start a path (`host:port/name`), so only a long key has one.
  if (
    password.includes("/") &&
    !(password.length >= LONG_KEY_LENGTH && BASE64.test(password))
  )
    return undefined;
  return maskableToken(password);
}

/**
 * The part of a value whose cut-off pieces are worth finding: its secret as
 * written, without the host, user or path around it. Undefined when that cannot
 * be told apart, which covers every value maskValue shows no characters of.
 */
export function pieceSource(value: string): string | undefined {
  const secret = maskableSecret(value);
  if (secret === undefined) return undefined;
  // As written: the line breaks of a key file are in the transcript too.
  const pem = PEM.exec(value.trim())?.[1];
  if (pem !== undefined) return pem.trim();
  // Encoded `user:password`: a piece could hold the user only.
  const decoded = decodedText(secret);
  if (decoded !== undefined && maskableSecret(decoded) !== decoded)
    return undefined;
  const isLongKey = secret.length >= LONG_KEY_LENGTH && BASE64.test(secret);
  return isLongKey ? secret : secret.slice(secret.lastIndexOf("/") + 1);
}

/**
 * What may be shown and stored for a value: nothing when its secret is short
 * or cannot be isolated. A match with a private key header is the exception:
 * it keeps its fingerprint, without last4, so that a judged key is recognised.
 */
export function maskValue(value: string): {
  last4?: string;
  fingerprint?: string;
} {
  const secret = maskableSecret(value);
  if (PRIVATE_KEY_HEADER.test(value)) {
    // normalizeValue leaves some armor lines, which are not part of the body.
    const body = normalizeValue(value.replace(PRIVATE_KEY_ARMOR, ""));
    if (body.length < MIN_MASKABLE_LENGTH) return {};
  } else if (secret === undefined) return {};
  return {
    ...(secret === undefined ? {} : { last4: secret.slice(-4) }),
    fingerprint: createHash("sha256")
      .update(normalizeValue(value))
      .digest("hex"),
  };
}

// ─── Formats that prove a value fake ─────────────────────────────────────────

export interface FormatContext {
  /** The gitleaks rule that matched. */
  rule?: string;
  /**
   * The text after each place the value stands in its transcript line. Empty
   * when it was not found there as written; unset when there is no line.
   */
  followers?: string[];
  isGitObject?: (hex: string) => boolean;
}

/**
 * Prefixes with GitHub's documented layout: 30 random characters and their
 * CRC32 as 6 base62 digits. `ghr_` and `github_pat_` are not confirmed to have
 * it, and neither is any other length.
 */
const GITHUB_TOKEN = /^gh[pous]_([0-9A-Za-z]{30})([0-9A-Za-z]{6})$/;
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** The match may be only the start of a longer token. */
const TOKEN_GOES_ON = /^(?:\w|[.-]\w)/;

function base62Checksum(text: string): string {
  let n = crc32(text);
  let out = "";
  for (let i = 0; i < 6; i++) {
    out = BASE62.charAt(n % 62) + out;
    n = Math.floor(n / 62);
  }
  return out;
}

function badChecksum(value: string, { followers }: FormatContext): boolean {
  const [, body, checksum] = GITHUB_TOKEN.exec(value) ?? [];
  if (!body || base62Checksum(body) === checksum) return false;
  return !followers?.some((f) => TOKEN_GOES_ON.test(f));
}

/** A whole armored key: a match may also stop at a later BEGIN marker. */
const ARMORED_KEY =
  /^-----BEGIN([ A-Z0-9_-]{0,100})PRIVATE KEY(?: BLOCK)?-----([\s\S]*)-----END[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----$/i;
/**
 * Fewest base64 characters of a key of a type, well below the smallest real
 * one (a P-256 `EC` key has about 68, an Ed25519 `PRIVATE KEY` 64).
 */
const MIN_KEY_DATA: Record<string, number> = {
  RSA: 300,
  DSA: 300,
  EC: 44,
  OPENSSH: 200,
};
const MIN_OTHER_KEY_DATA = 48;
/** Key files are wrapped at 64 or more; words and identifiers are shorter. */
const KEY_DATA_RUN = /[A-Za-z0-9+/=]{16,}/g;
/** Terminal colour codes, raw or as JSON escapes them. */
const ANSI = new RegExp(
  `(?:${String.fromCharCode(27)}|\\\\+u001b)\\[[0-9;]*[A-Za-z]`,
  "gi",
);

function badPrivateKey(value: string): boolean {
  const [, type, body] = ARMORED_KEY.exec(value) ?? [];
  if (type === undefined || body === undefined) return false;
  const text = body
    .replace(ANSI, "\n")
    .replace(/\\+u([0-9a-f]{4})/gi, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    )
    .replace(/\\+\//g, "/")
    .replace(/\\+[nrt]/g, "\n");
  // Counts anything that could be key data, so line numbers and headers only
  // make a key look longer.
  const length = (text.match(KEY_DATA_RUN) ?? []).join("").length;
  const name = type.trim().toUpperCase();
  return length < (MIN_KEY_DATA[name] ?? MIN_OTHER_KEY_DATA);
}

/** Fewest signature bytes per JWS algorithm (RSA: a 512-bit key). */
const SIGNATURE_BYTES: Record<string, number> = {
  HS256: 32,
  HS384: 48,
  HS512: 64,
  RS256: 64,
  RS384: 64,
  RS512: 64,
  PS256: 64,
  PS384: 64,
  PS512: 64,
  ES256: 64,
  ES256K: 64,
  ES384: 96,
  ES512: 132,
  EdDSA: 64,
  Ed25519: 64,
};
const THREE_PARTS = /^ey[\w+/-]*\.[\w+/-]*\.[\w+/-]*={0,2}$/;
/** An escaped line break or tab, with the line number that may follow it. */
const ESCAPED_BREAK = /(?:\\+[nrt](?:\d+\\+t)?)+/;
/** The next line of a wrapped token, after an optional line number. */
const NEXT_LINE =
  /^(?:(?:\\+[nr]|\r?\n)(?:[ \t]|\\+t)*(?:\d+(?:\\+t|\u2192|:|\t)[ \t]*)?)+([\w+/=-]+)/;

/**
 * Backslashes and escaped breaks gitleaks takes into the end of a match: those
 * of the closing quote or line break after the token.
 */
const TRAILING_ESCAPES = /\\[\\nrt]*$/;
/** A closing quote and the next string, as in `"ey..." + "..."`. */
const SPLIT_STRING = /^\\*["'`](?:[\s\d+.:\u2192]|\\[nrt]?)*["'`][\w+/-]/;

/** The JSON object a part encodes, else undefined. */
function jsonPart(part: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(Buffer.from(part, "base64").toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value)
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

/** Characters of the token on the lines after it, if it was wrapped. */
function wrappedLength(follower: string): number {
  let rest = follower;
  let length = 0;
  for (let m = NEXT_LINE.exec(rest); m; m = NEXT_LINE.exec(rest)) {
    length += (m[1] as string).length;
    rest = rest.slice(m[0].length);
  }
  return length;
}

/** Whether one reading of a token may be a working one. */
function mayBeJwt(token: string, wrapped: number): boolean {
  const [head, payload, signature] = token.split(".") as [
    string,
    string,
    string,
  ];
  const header = jsonPart(head);
  if (!header) return false;
  // A compressed, nested or detached payload is not JSON.
  if (["zip", "cty", "enc", "b64"].some((k) => k in header)) return true;
  const alg = header.alg;
  if (typeof alg === "string" && alg.toLowerCase() === "none") return true;
  // Not known to be a JWT: other signed formats also start with a JSON part.
  if (typeof alg !== "string" || !Object.hasOwn(SIGNATURE_BYTES, alg))
    return true;
  if (!jsonPart(payload)) return false;
  // A longer signature is kept: text can be glued to the end of a real one.
  const length = signature.replace(/=+$/, "").length + wrapped;
  return Math.floor((length * 3) / 4) >= (SIGNATURE_BYTES[alg] as number);
}

function badJwt(value: string, context: FormatContext): boolean {
  // The escapes belong to the text after the token, where they show a wrap.
  const escapes = TRAILING_ESCAPES.exec(value)?.[0] ?? "";
  const token = value.slice(0, value.length - escapes.length);
  const followers = (context.followers ?? []).map((f) => escapes + f);
  if (followers.some((f) => SPLIT_STRING.test(f))) return false;
  const segments = token.replace(/\\+\//g, "/").split(ESCAPED_BREAK);
  // The value as a wrapped token, and cut at each line break as a token with
  // other text after it.
  const readings = segments.map((_, i) => segments.slice(0, i + 1).join(""));
  const whole = readings.at(-1) as string;
  // Not this format: an encrypted token has five parts.
  if (!THREE_PARTS.test(whole)) return false;
  const wrapped = Math.max(0, ...followers.map(wrappedLength));
  return !readings.some(
    (r) => THREE_PARTS.test(r) && mayBeJwt(r, r === whole ? wrapped : 0),
  );
}

const HEX_OBJECT = /^[0-9a-f]{40}$/i;

/**
 * Why a matched value's own format proves it cannot be a working key, or null
 * to keep it. A value that only looks fake is kept, as is any doubt.
 */
export function disproven(
  value: string,
  context: FormatContext = {},
): DropReason | null {
  const { rule, followers, isGitObject } = context;
  // Decoded by gitleaks, or the line is gone: its surroundings are unknown.
  if (followers?.length === 0) return null;
  try {
    if (badChecksum(value, context)) return "bad_checksum";
    if (badPrivateKey(value)) return "bad_private_key";
    if (badJwt(value, context)) return "bad_jwt";
    if (
      rule === "sourcegraph-access-token" &&
      HEX_OBJECT.test(value) &&
      isGitObject?.(value)
    )
      return "git_object";
  } catch {
    return null;
  }
  return null;
}

/** Rule ids are the same in gitleaks and Betterleaks v2. */
export const KIND_LABELS: Record<string, string> = {
  "anthropic-api-key": "Anthropic API key",
  "aws-access-token": "AWS access key",
  "gcp-api-key": "Google API key",
  "github-app-token": "GitHub app token",
  "github-fine-grained-pat": "GitHub fine-grained token",
  "github-oauth": "GitHub OAuth token",
  "github-pat": "GitHub personal access token",
  jwt: "JSON Web Token",
  "npm-access-token": "npm access token",
  "openai-api-key": "OpenAI API key",
  "private-key": "Private key",
  "slack-bot-token": "Slack bot token",
  "slack-webhook-url": "Slack webhook URL",
  "stripe-access-token": "Stripe key",
};

export function kindLabel(rule: string): string {
  return Object.hasOwn(KIND_LABELS, rule)
    ? (KIND_LABELS[rule] as string)
    : rule;
}
