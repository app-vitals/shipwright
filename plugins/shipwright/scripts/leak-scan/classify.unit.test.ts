import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  classify,
  isBrokerPlaceholder,
  kindLabel,
  maskValue,
  normalizeValue,
} from "./classify.ts";

// Every key-shaped value is assembled at runtime so no scanner flags this file.
const j = (...p: string[]) => p.join("");
const REAL = j("gh", "p_", "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6");
const why = (v: string, lineType?: string) => classify(v, { lineType });

describe("classify", () => {
  it("keeps real-looking keys, including test-mode keys", () => {
    expect(why(REAL)).toBeNull();
    expect(why(j("sk", "_test_", "4eC39HqLyjWDarjtT1zdp7dc"))).toBeNull();
    expect(why(j("AKIA", "Q3EGRIH7MZ2KD8PT"))).toBeNull();
    expect(why("$ecretPassw0rd-9Qx7")).toBeNull();
  });

  it("drops published example values", () => {
    for (const v of [
      j("AKIA", "IOSFODNN7", "EXAMPLE"),
      j("wJalrXUtnFEMI/K7MDENG/", "bPxRfiCY", "EXAMPLEKEY"),
      j(
        [["eyJ", "hbGciOiJIUzI1NiJ9"].join(""), "eyJzdWIiOiIxIn0", ""].join(
          ".",
        ),
        "SflKxwRJSMeKKF2QT4",
        "fwpMeJf36POk6yJV_adQssw5c",
      ),
    ])
      expect(why(v)).toBe("example");
  });

  it("drops placeholders", () => {
    for (const v of [
      "broker-managed",
      "broker-managed:some-org",
      "<your-token>",
      "${API_KEY}",
      "{{ secrets.token }}",
      "${API_USER}:${API_PASSWORD}",
      "{{ user }}:<your-password>",
      "$API_KEY",
      "your-api-key-here",
      "please-changeme",
      "replace_me",
      "admin:changeme",
      "changeme:replace_me",
      "sk-your-openai-key-here",
      j("gh", "p_", "0".repeat(36)),
      j("gh", "p_", "ababab".repeat(6)),
    ])
      expect(why(v)).toBe("placeholder");
  });

  it("keeps a real value next to a placeholder", () => {
    const real = "Q7w2E9r4T1y6U3i8";
    for (const v of [
      `\${API_USER}:${real}`,
      `{{ user }}:${real}`,
      `<api-key-id>:${real}`,
      `${real}\${SUFFIX}`,
      "${API_USER}:pw7Q",
    ])
      expect(why(v)).toBeNull();
  });

  it("keeps a real value next to any other drop marker", () => {
    const real = "Q7w2E9r4T1y6U3i8";
    for (const v of [
      `changeme:${real}`,
      `${real}:changeme`,
      `replace_me:${real}`,
      `changeme-${real}`,
      `your-key-here:${real}`,
      `your-${real}-here`,
      "changeme:pw7Q",
      "changeme:!#%^",
      `fake:${real}`,
      `dummy:${real}`,
      `mock-user:${real}`,
      `1234567890:${real}`,
      `****:${real}`,
      "****:pw7Q",
      "****\\npw7Q",
      `${real}...`,
      `xxxxxxxx-${real}`,
      `redacted ${real}`,
      `${real}:MYEXAMPLE`,
      `${real}:00000000`,
      "Q7w2E9r4-00000000",
    ])
      expect([v, why(v)]).toEqual([v, null]);
  });

  it("drops masked values", () => {
    for (const v of [
      j("gh", "p_", "****************"),
      "abcd••••wxyz",
      "sk-ant-…9fQ2",
      "sk-ant-...9fQ2",
      j("AKIA", "X".repeat(16)),
      j("gh", "p_", "REDACTED"),
      "admin:********",
      j(
        "https://hooks.slack",
        ".com/services/T00000000/B00000000/",
        "X".repeat(24),
      ),
    ])
      expect(why(v)).toBe("masked");
  });

  it("drops fixtures", () => {
    for (const v of [
      j("gh", "p_", "fake_Q7w2E9r4T1y6U3i8"),
      "my-dummy-9Qx7Lm2Pz",
      "synthetic-alpha-9Qx7",
      j("gh", "p_", "abcdefghij", "Q7w2E9r4"),
      j("sk-", "1234567890", "Q7w2E9r4"),
    ])
      expect(why(v)).toBe("fixture");
  });

  it("drops API feature names only in api-request lines", () => {
    for (const v of [
      "oauth-2025-04-20",
      "claude-code-20250219",
      "context-1m-2025-08-07",
      "output-128k-2025-02-19",
    ]) {
      expect(why(v, "api-request")).toBe("feature_name");
      expect(why(v, "user")).toBeNull();
      expect(why(v)).toBeNull();
    }
    expect(why(REAL, "api-request")).toBeNull();
    for (const v of ["key-a1b2-c3d4-e5f6-2025-08-07", "key-q7w2e9r4t1y6-20250807"])
      expect(why(v, "api-request")).toBeNull();
  });
});

describe("isBrokerPlaceholder", () => {
  it("matches only the placeholder", () => {
    expect(isBrokerPlaceholder("broker-managed")).toBe(true);
    expect(isBrokerPlaceholder("broker-managed:org-1")).toBe(true);
    expect(isBrokerPlaceholder("broker-managed-9Qx7Lm2Pz")).toBe(false);
    expect(isBrokerPlaceholder(REAL)).toBe(false);
  });
});

describe("normalizeValue", () => {
  it("strips escapes, whitespace and PEM armor", () => {
    expect(normalizeValue(`${REAL}\\n`)).toBe(REAL);
    expect(normalizeValue(` ${REAL}\\\\n\n`)).toBe(REAL);
    const armor = (w: string) => `-----${w} PRIVATE ${"KEY"}-----`;
    expect(
      normalizeValue(`${armor("BEGIN")}\\nQUJD\\nREVG\\n${armor("END")}`),
    ).toBe("QUJDREVG");
    expect(
      normalizeValue(`${armor("BEGIN")}\nQUJD\nREVG\n${armor("END")}\n`),
    ).toBe("QUJDREVG");
  });
});

describe("maskValue", () => {
  it("gives last4 and a sha256 fingerprint for long values", () => {
    expect(maskValue(REAL)).toEqual({
      last4: REAL.slice(-4),
      fingerprint: createHash("sha256").update(REAL).digest("hex"),
    });
  });
  it("shows nothing for values under 16 characters", () => {
    expect(maskValue("Q7w2E9r4T1y6U3i")).toEqual({});
    expect(maskValue("Q7w2E9r4T1y6U3i\\n\\n")).toEqual({});
    expect(maskValue("Q7w2E9r4T1y6U3i8").last4).toBe("U3i8");
  });
  it("measures only the password of a compound value", () => {
    for (const v of [
      "administrator:pw7Qz9x",
      "administrator:pw7Qz9x\\n",
      "administrator:pw7Qz9x@db.internal.example.org",
      "https://administrator:pw7Qz9x@db.internal.example.org/path",
    ])
      expect([v, maskValue(v)]).toEqual([v, {}]);
    expect(maskValue("administrator:Q7w2E9r4T1y6U3i8")).toEqual({
      last4: "U3i8",
      fingerprint: expect.any(String),
    });
  });
});

describe("kindLabel", () => {
  it("labels known rules and falls back to the rule id", () => {
    expect(kindLabel("github-fine-grained-pat")).toBe(
      "GitHub fine-grained token",
    );
    expect(kindLabel("some-new-rule")).toBe("some-new-rule");
    expect(kindLabel("constructor")).toBe("constructor");
  });
});
