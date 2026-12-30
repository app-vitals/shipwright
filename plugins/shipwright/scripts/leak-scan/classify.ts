/**
 * Pure helpers over one matched value: is it worth filing, how is it grouped,
 * and how much of it may be shown. Nothing here logs or persists a value.
 * When unsure, a value is kept.
 */
import { createHash } from "node:crypto";

export type DropReason =
  | "example"
  | "placeholder"
  | "masked"
  | "fixture"
  | "feature_name";

/** The reason counted when the fields of one value have different ones. */
const REASON_ORDER: DropReason[] = [
  "example",
  "masked",
  "placeholder",
  "fixture",
];

/** Shorter secrets show no characters and get no fingerprint. */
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
const FEATURE_NAME =
  /^[a-z]+(-([a-z]+|v?\d{1,3}[a-z]?))*-\d{4}-?\d{2}-?\d{2}$/;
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

/** The password of `user:password` or `user:password@host`, else the value. */
function secretPart(value: string): string {
  return value.slice(value.lastIndexOf(":") + 1).split("@")[0] as string;
}

/** What may be shown and stored for a value: nothing when its secret is short. */
export function maskValue(value: string): {
  last4?: string;
  fingerprint?: string;
} {
  const v = normalizeValue(value);
  if (secretPart(v).length < MIN_MASKABLE_LENGTH) return {};
  return {
    // Backticks and control characters would break the task's markdown.
    last4: v.slice(-4).replace(/[`\p{Cc}]/gu, "?"),
    fingerprint: createHash("sha256").update(v).digest("hex"),
  };
}

const KIND_LABELS: Record<string, string> = {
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
