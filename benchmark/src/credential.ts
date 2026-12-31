/**
 * The model credential of a run: read from an injected environment, handed only
 * to the headless run, and removed from any text that is kept or thrown.
 */

/** Exactly one of the two; spreads into buildLaunch's parameters. */
export type Credential = { oauthToken: string } | { apiKey: string };

/** The benchmark's OAuth token when set, else the API key. */
export function readCredential(
  env: Record<string, string | undefined>,
): Credential {
  const oauthToken = env.SHIPWRIGHT_BENCHMARK_OAUTH_TOKEN?.trim();
  if (oauthToken) return { oauthToken };
  const apiKey = env.ANTHROPIC_API_KEY?.trim();
  if (apiKey) return { apiKey };
  throw new Error(
    "no model credential: set SHIPWRIGHT_BENCHMARK_OAUTH_TOKEN or ANTHROPIC_API_KEY",
  );
}

/** One character as it is, or as JSON may write it, quoted any number of times. */
function anySpelling(char: string): string {
  const hex = char.charCodeAt(0).toString(16).padStart(4, "0");
  const digits = hex.replace(/[a-f]/g, (d) => `[${d}${d.toUpperCase()}]`);
  const literal = char === "\\" ? "\\\\+" : `\\\\*\\u${hex}`;
  return `(?:\\\\+u${digits}|${literal})`;
}

/** Replaces every occurrence of the credential in a text. */
export function redactor(credential: Credential): (text: string) => string {
  const secret =
    "oauthToken" in credential ? credential.oauthToken : credential.apiKey;
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- the pattern is this run's own credential with each character written as a unicode escape, so none of it is read as regex syntax
  const pattern = new RegExp(secret.split("").map(anySpelling).join(""), "g");
  return (text) => text.replace(pattern, "[credential]");
}
