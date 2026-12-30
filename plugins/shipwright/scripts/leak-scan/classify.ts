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

/** Shorter values show no characters and get no fingerprint. */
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
const SEPARATORS = /^[\s:;,.@/_=&?"'-]*$/;
const PLACEHOLDERS = [
  /^\$([A-Z_][A-Z0-9_]*|[a-z_]+)$/,
  /(^|[-_])your[-_].*[-_]here($|[-_])/i,
  /(^|[^a-z])(change[-_]?me|replace[-_]?me)($|[^a-z])/i,
];
const MASKED = /\*{3,}|•{3,}|…|\.{3,}|[xX]{8,}|redacted/i;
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

/** Template parts and separators only: `${USER}:<real password>` is kept. */
function isTemplate(value: string): boolean {
  const rest = value.replace(TEMPLATE_PART, "");
  return rest !== value && SEPARATORS.test(rest);
}

/** The token without its type prefix is one or two characters repeated. */
function lowVariety(value: string): boolean {
  const body = value
    .replace(/^(AKIA|ASIA|AIza)/, "")
    .replace(/^([A-Za-z0-9]{1,8}[_-]){1,3}/, "");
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

/** Why a matched value is not a leaked key, or null to keep it. */
export function classify(
  value: string,
  { lineType }: { lineType?: string } = {},
): DropReason | null {
  const v = normalizeValue(value);
  if (
    EXAMPLE_VALUES.includes(v) ||
    /EXAMPLE(KEY)?$/.test(v) ||
    v.endsWith(EXAMPLE_JWT_SIGNATURE)
  )
    return "example";
  if (lineType === "api-request" && FEATURE_NAME.test(v)) return "feature_name";
  if (MASKED.test(v)) return "masked";
  // `value` too: stripping whitespace would break `{{ a }}`.
  if (
    isBrokerPlaceholder(v) ||
    [v, value].some(
      (s) => isTemplate(s) || PLACEHOLDERS.some((p) => p.test(s)),
    ) ||
    lowVariety(v)
  )
    return "placeholder";
  if (FIXTURE_WORD.test(v) || hasSequence(v)) return "fixture";
  return null;
}

/** What may be shown and stored for a value: nothing when it is short. */
export function maskValue(value: string): {
  last4?: string;
  fingerprint?: string;
} {
  const v = normalizeValue(value);
  if (v.length < MIN_MASKABLE_LENGTH) return {};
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
