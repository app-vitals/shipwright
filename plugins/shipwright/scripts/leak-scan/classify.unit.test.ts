import { describe, expect, it } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  classify,
  disproven,
  isBrokerPlaceholder,
  kindLabel,
  maskValue,
  normalizeValue,
  pieceSource,
} from "./classify.ts";
import { githubToken } from "./github-token.fixture.ts";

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
    for (const v of [
      "key-a1b2-c3d4-e5f6-2025-08-07",
      "key-q7w2e9r4t1y6-20250807",
    ])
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
  it("shows nothing for a short password in any compound value", () => {
    const pw = "pw7Qz9x";
    const b64 = (v: string) => Buffer.from(v).toString("base64");
    for (const v of [
      `Server=db;User=app;Password=${pw}`,
      `SERVER = db.internal.example.org; PWD = "${pw}";`,
      `Password=${pw};Server=db.internal.example.org`,
      `postgres://app:${pw}@db:5432/app?sslmode=require`,
      `postgres://app:${pw}@db.internal.example.org:5432/administrator_db`,
      `postgres:\\/\\/app:${pw}@db:5432\\/app`,
      `postgres://app:${pw}@longer@db.internal.example.org/app`,
      `postgres://db.internal.example.org/app?user=app&password=${pw}`,
      `https://api.example.org/v1/things?token=${pw}`,
      `redis://:${pw}@cache.internal.example.org:6379/0`,
      `host=db.internal.example.org password=${pw}`,
      `user=administrator&password=${pw}`,
      `{"user":"administrator","password":"${pw}"}`,
      `{\\"user\\":\\"administrator\\",\\"password\\":\\"${pw}\\"}`,
      `administrator ${pw}`,
      `administrator\\n${pw}`,
      `administrator/${pw}`,
      `administrator%3A${pw}`,
      `db.internal.example.org:5432:app:administrator:${pw}`,
      b64(`administrator:${pw}`),
      b64(`administrator:${pw}`).replace(/=+$/, ""),
      b64(`Server=db;User=app;Password=${pw}`),
      `Basic ${b64(`administrator:${pw}`)}`,
    ])
      expect([v, maskValue(v)]).toEqual([v, {}]);
  });
  it("shows the end of a long password, not of the text after it", () => {
    const pw = "Q7w2E9r4T1y6U3i8";
    for (const v of [
      `postgres://app:${pw}@db:5432/app?sslmode=require`,
      `app:${pw}@db.internal.example.org`,
    ])
      expect(maskValue(v)).toEqual({
        last4: "U3i8",
        fingerprint: createHash("sha256").update(v).digest("hex"),
      });
    const basic = Buffer.from(`app:${pw}`).toString("base64");
    expect(maskValue(basic).last4).toBe(basic.slice(-4));
  });
  it("still masks long keys with slashes, webhooks and PEM bodies", () => {
    const aws = j("q8Zr3TnL/k2VwX9sB+", "m4Yc7HdJ1/fGp6Ru0/aEo5");
    expect(aws).toHaveLength(40);
    const hook = j(
      "https://hooks.slack",
      ".com/services/T0A1/B0C2/",
      "q8Zr3TnLk2VwX9sBm4Yc7HdJ",
    );
    const der = Buffer.from([
      48, 130, 1, 2, 0, 255, 254, 7, 9, 200, 1, 3, 5, 250,
    ]).toString("base64");
    const armor = (w: string) => j("-----", w, " PRIVATE KEY-----");
    const pem = `${armor("BEGIN")}\\n${der.slice(0, 9)}\\n${der.slice(9)}\\n${armor("END")}\\n`;
    for (const [v, end] of [
      [aws, aws],
      [`AKID:${aws}`, aws],
      [hook, hook],
      [pem, der],
    ] as const)
      expect(maskValue(v)).toEqual({
        last4: end.slice(-4),
        fingerprint: expect.any(String),
      });
  });
});

describe("maskValue: private key matches with no isolated secret", () => {
  const armor = (edge: string, type = "") =>
    j("-----", edge, " ", type, "PRIVATE KEY-----");
  const body = "Q7w2E9r4T1y6U3i8".repeat(4);
  const printOnly = (v: string) => ({
    fingerprint: createHash("sha256").update(normalizeValue(v)).digest("hex"),
  });
  const encrypted = String(
    generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: {
        type: "sec1",
        format: "pem",
        cipher: "aes-256-cbc",
        passphrase: "Q7w2E9r4T1y6U3i8",
      },
    }).privateKey,
  ).trim();
  const pem = (inner: string, type = "") =>
    `${armor("BEGIN", type)}\n${inner}\n${armor("END", type)}`;
  const shapes: Record<string, string> = {
    "encrypted with header lines": encrypted,
    "encrypted, JSON-escaped": JSON.stringify(encrypted).slice(1, -1),
    "diff output with a hyphen in the body": pem(`-${body}\n+${body}`),
    "grep output": pem(`key.pem-2-${body}`, "RSA "),
    "two headers": `${armor("BEGIN")} see ${pem(body)}`,
    "lowercase armor": pem(`${body}-1`).toLowerCase(),
    "armored block": pem(`Comment: a-b\n${body}`, "PGP ").replaceAll(
      "KEY-----",
      "KEY BLOCK-----",
    ),
    "no key in it": `${armor("BEGIN")} is the marker we look for - see ${armor("END")}`,
  };

  for (const [name, value] of Object.entries(shapes))
    it(`fingerprints without last4 or pieces: ${name}`, () => {
      expect(maskValue(value)).toEqual(printOnly(value));
      expect(pieceSource(value)).toBeUndefined();
    });

  it("gives nothing for a normalized body under the minimum length", () => {
    const short = "Q7w2-E9r4";
    for (const v of [
      pem(short),
      pem(short, "ENCRYPTED "),
      pem(short).toLowerCase(),
      pem(short).replaceAll("PRIVATE", "X_PRIVATE"),
      `${armor("BEGIN")}\n${armor("BEGIN")}\n${short}`,
      armor("BEGIN"),
    ])
      expect([v, maskValue(v)]).toEqual([v, {}]);
  });

  it("gives nothing for the same text without a private key header", () => {
    expect(maskValue(`see - ${body}`)).toEqual({});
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

const BODY = "Zk4Qm9Tn2Vx7Rb5Wc8Ld3Pf6Hs1Jg0";
/** Changes the last character, so the value no longer verifies. */
const damage = (v: string) => v.slice(0, -1) + (v.endsWith("a") ? "b" : "a");

describe("disproven: GitHub token checksum", () => {
  it("keeps a token with a correct checksum, for every checked prefix", () => {
    for (const prefix of ["ghp", "gho", "ghu", "ghs"])
      expect(disproven(githubToken(BODY, prefix))).toBeNull();
  });

  it("drops a token whose checksum does not match", () => {
    for (const prefix of ["ghp", "gho", "ghu", "ghs"])
      expect(disproven(damage(githubToken(BODY, prefix)))).toBe("bad_checksum");
  });

  // The fixture repeats the algorithm under test; this checksum is not ours.
  // Published since January 2022 in the tests of the base62-token package, as
  // one of its "actual, real-world GitHub tokens":
  // https://github.com/therootcompany/base62-token.js/blob/17dfd0700742c6b352844bd6ba568cf22269e6b1/test.js
  it("agrees with a published token this repo did not compute", () => {
    const body = ["zQWBuTSOoR", "i4A9spHcVY", "5ncnsDkxkJ"];
    const checksum = ["0mL", "q17"];
    expect(disproven(j("ghp_", ...body, ...checksum))).toBeNull();
    const changed = ["zQWBuTSOoR", "i4A9spHcVZ", "5ncnsDkxkJ"];
    expect(disproven(j("ghp_", ...changed, ...checksum))).toBe("bad_checksum");
  });

  it("keeps formats whose layout is not confirmed", () => {
    for (const v of [
      damage(githubToken(BODY, "ghr")),
      j("github", "_pat_", "a1B2".repeat(20), "c3"),
      j("ghs_", "12345_", BODY, ".", BODY),
      // Not 40 characters: another layout.
      j(githubToken(BODY), "Q7w2"),
      githubToken(BODY).slice(0, -1),
    ])
      expect(disproven(v)).toBeNull();
  });

  it("keeps a match that is the start of a longer string", () => {
    const cut = damage(githubToken(BODY));
    for (const follower of ["Q7w2E9", "_more", ".eyJzdWIi", "-x1"])
      expect(disproven(cut, { followers: ['"', follower] })).toBeNull();
    for (const follower of ['"}', "\\nexport A=1", ". Done", " next", ""])
      expect(disproven(cut, { followers: [follower] })).toBe("bad_checksum");
  });

  it("keeps a match that was not found as written in its line", () => {
    expect(disproven(damage(githubToken(BODY)), { followers: [] })).toBeNull();
  });
});

const PKCS8 = { type: "pkcs8", format: "pem" } as const;
const cipher = { cipher: "aes-256-cbc", passphrase: "Q7w2E9r4T1y6U3i8" };
const pub = { type: "spki", format: "pem" } as const;
const rsa = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: pub,
  privateKeyEncoding: PKCS8,
}).privateKey;
const ec = generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
  publicKeyEncoding: pub,
  privateKeyEncoding: PKCS8,
}).privateKey;
const ed = generateKeyPairSync("ed25519", {
  publicKeyEncoding: pub,
  privateKeyEncoding: PKCS8,
}).privateKey;

function privateKeys(): string[] {
  const legacy = (type: "pkcs1" | "sec1", extra = {}) =>
    ({ type, format: "pem", ...extra }) as const;
  const rsaOf = (privateKeyEncoding: object) =>
    generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: pub,
      privateKeyEncoding: privateKeyEncoding as typeof PKCS8,
    }).privateKey;
  const ecOf = (privateKeyEncoding: object) =>
    generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
      publicKeyEncoding: pub,
      privateKeyEncoding: privateKeyEncoding as typeof PKCS8,
    }).privateKey;
  return [
    rsa,
    ec,
    ed,
    rsaOf(legacy("pkcs1")),
    ecOf(legacy("sec1")),
    // `Proc-Type` and `DEK-Info` headers.
    rsaOf(legacy("pkcs1", cipher)),
    ecOf(legacy("sec1", cipher)),
    generateKeyPairSync("ed25519", {
      publicKeyEncoding: pub,
      privateKeyEncoding: { ...PKCS8, ...cipher },
    }).privateKey,
  ].map((k) => String(k).trim());
}

/**
 * A new unencrypted Ed25519 key as `ssh-keygen` writes it, without a comment:
 * the smallest key of the OpenSSH format (PROTOCOL.key in the OpenSSH source).
 */
function opensshKey(): string {
  const jwk = generateKeyPairSync("ed25519").privateKey.export({
    format: "jwk",
  });
  const publicKey = Buffer.from(String(jwk.x), "base64url");
  const seed = Buffer.from(String(jwk.d), "base64url");
  const uint32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const field = (v: string | Buffer) => {
    const b = Buffer.from(v as string);
    return Buffer.concat([uint32(b.length), b]);
  };
  const publicFields = Buffer.concat([field("ssh-ed25519"), field(publicKey)]);
  const check = uint32(0x5a17c3e9);
  const secret = Buffer.concat([
    check,
    check,
    publicFields,
    field(Buffer.concat([seed, publicKey])),
    field(""),
  ]);
  // Padded with 1, 2, 3... to the 8-byte block of the `none` cipher.
  const padding = Buffer.from(
    Array.from({ length: (8 - (secret.length % 8)) % 8 }, (_, i) => i + 1),
  );
  const data = Buffer.concat([
    Buffer.from("openssh-key-v1\0"),
    field("none"),
    field("none"),
    field(""),
    uint32(1),
    field(publicFields),
    field(Buffer.concat([secret, padding])),
  ]).toString("base64");
  const armor = (edge: string) =>
    j("-----", edge, " OPENSSH ", "PRIVATE KEY-----");
  return [armor("BEGIN"), ...(data.match(/.{1,70}/g) ?? []), armor("END")].join(
    "\n",
  );
}

/** The shapes a key file takes in a transcript. */
function forms(pem: string): string[] {
  const lines = pem.split("\n");
  const numbered = (sep: string) =>
    lines.map((l, i) => `     ${i + 1}${sep}${l}`).join("\n");
  const jsonEscape = (v: string) => JSON.stringify(v).slice(1, -1);
  const plain = [
    pem,
    numbered("\u2192"),
    numbered(":"),
    numbered("\t"),
    lines.join("\r\n"),
    lines.join(" "),
    lines.map((l) => `    ${l}`).join("\n"),
    lines
      .map((l) => `+${l}`)
      .join("\n")
      .slice(1),
    // Coloured output.
    lines.join("\u001b[0m\n\u001b[32m"),
  ];
  return [
    ...plain,
    ...plain.map(jsonEscape),
    ...plain.map((v) => jsonEscape(jsonEscape(v))),
    plain[0]!.replaceAll("/", "\\/").replaceAll("\n", "\\n"),
  ];
}

describe("disproven: private key data", () => {
  const armor = (edge: string, type = "") =>
    j("-----", edge, " ", type, "PRIVATE KEY-----");
  const pem = (body: string, type = "") =>
    `${armor("BEGIN", type)}\n${body}\n${armor("END", type)}`;

  it("keeps generated keys, plain, escaped and line-numbered", () => {
    for (const key of privateKeys())
      for (const form of forms(key)) expect(disproven(form)).toBeNull();
  });

  it("keeps the smallest real OpenSSH key", () => {
    for (const form of forms(opensshKey())) expect(disproven(form)).toBeNull();
  });

  it("drops a text too short for its type, or that is not key data", () => {
    const short = "MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn";
    for (const v of [
      pem(short),
      pem(`${short}...`, "RSA "),
      pem(`${short}\\n...\\n`, "OPENSSH "),
      pem("${process.env.SOME_PRIVATE_KEY_BODY_FROM_THE_SECRET_STORE}"),
      pem(
        "this is not a real key, it only stands where the key data of a file would be",
      ),
      // Long enough for an EC key, not for an RSA one.
      pem("Q7w2E9r4".repeat(10), "RSA "),
    ])
      expect(disproven(v)).toBe("bad_private_key");
  });

  it("keeps a match that does not end with an END marker", () => {
    // The lazy match can stop at the next BEGIN marker, before the real data.
    const v = `${armor("BEGIN")} is the marker we look for in files, see here: ${armor("BEGIN")}`;
    expect(disproven(v)).toBeNull();
  });
});

const b64url = (v: string | Buffer) => Buffer.from(v).toString("base64url");
const jwtOf = (
  header: object,
  signature: string,
  payload: object = { sub: "1" },
) =>
  [
    b64url(JSON.stringify(header)),
    b64url(JSON.stringify(payload)),
    signature,
  ].join(".");
const signatureOf = (bytes: number) => b64url(Buffer.alloc(bytes, 7));

describe("disproven: JWT", () => {
  const hs256 = jwtOf({ alg: "HS256", typ: "JWT" }, signatureOf(32));

  it("keeps a correctly signed token", () => {
    const head = b64url(JSON.stringify({ alg: "RS256" }));
    const body = b64url(JSON.stringify({ sub: "1" }));
    const signature = b64url(
      sign("sha256", Buffer.from(`${head}.${body}`), rsa),
    );
    expect(disproven(`${head}.${body}.${signature}`)).toBeNull();
    expect(disproven(hs256)).toBeNull();
  });

  it("drops a signature too short for the algorithm", () => {
    for (const [alg, bytes] of [
      ["HS256", 32],
      ["HS384", 48],
      ["HS512", 64],
      ["RS256", 64],
      ["PS512", 64],
      ["ES256", 64],
      ["ES384", 96],
      ["ES512", 132],
      ["EdDSA", 64],
    ] as const) {
      expect(disproven(jwtOf({ alg }, signatureOf(bytes)))).toBeNull();
      expect(disproven(jwtOf({ alg }, signatureOf(bytes - 1)))).toBe("bad_jwt");
    }
  });

  it("drops a token whose parts do not decode", () => {
    const [head, body] = hs256.split(".") as [string, string];
    const junk = "eyJub3QganNvbiBhdCBhbGwgbm90";
    for (const v of [
      `${junk}.${body}.${signatureOf(32)}`,
      `${head}.${junk}.${signatureOf(32)}`,
    ])
      expect(disproven(v)).toBe("bad_jwt");
  });

  it("keeps unsigned, encrypted and unknown tokens", () => {
    for (const v of [
      jwtOf({ alg: "none" }, ""),
      jwtOf({ alg: "XX999" }, "abc"),
      jwtOf({ typ: "JWT" }, "abc"),
      // Signed by another scheme: JSON, timestamp, signature.
      [b64url(JSON.stringify({ user: 1 })), "aVJ3Qg", signatureOf(20)].join(
        ".",
      ),
      [b64url(JSON.stringify({ alg: "XX999" })), "aVJ3Qg", "abc"].join("."),
      jwtOf({ alg: "HS256", zip: "DEF" }, signatureOf(32)),
      [hs256, "aaaa", "bbbb"].join("."),
    ])
      expect(disproven(v)).toBeNull();
  });

  it("keeps a longer signature, as text can be glued to a real one", () => {
    expect(disproven(`${hs256}done`)).toBeNull();
    expect(disproven(`${hs256}\\nexport`)).toBeNull();
  });

  it("keeps a wrapped or escaped token", () => {
    const cut = (at: number, by: string) =>
      hs256.slice(0, at) + by + hs256.slice(at);
    for (const at of [30, hs256.length - 20]) {
      expect(disproven(cut(at, "\\n"))).toBeNull();
      expect(disproven(cut(at, "\\\\n"))).toBeNull();
      expect(disproven(cut(at, "\\n12\\t"))).toBeNull();
    }
    const head = hs256.slice(0, -20);
    const tail = hs256.slice(-20);
    for (const follower of [
      `\\n${tail}"`,
      `\\n    13\u2192${tail}`,
      `\\r\\n${tail}`,
    ])
      expect(disproven(head, { followers: [follower] })).toBeNull();
    for (const follower of ['"', "\\nexport A=1", ` ${tail}`])
      expect(disproven(head, { followers: [follower] })).toBe("bad_jwt");
  });

  // Gitleaks takes the backslash of an escaped quote or break into the match.
  it("drops a quoted fake, whose match ends with the quote's backslash", () => {
    const fake = jwtOf({ alg: "HS256" }, signatureOf(12));
    for (const [escapes, follower] of [
      ["\\", '"}'],
      ["\\\\\\", '"}\\"'],
      ["\\", '",\\"b\\":\\"c\\"'],
      ["\\n", " next"],
    ] as const)
      expect(disproven(fake + escapes, { followers: [follower] })).toBe(
        "bad_jwt",
      );
  });

  it("keeps a real token whose match ends with escapes", () => {
    expect(disproven(`${hs256}\\`, { followers: ['"}'] })).toBeNull();
    const head = hs256.slice(0, -20);
    const tail = hs256.slice(-20);
    for (const [escapes, follower] of [
      // Wrapped, with the break inside the match.
      ["\\n", `    13\u2192${tail}`],
      ["\\\\\\n", `    ${tail}`],
      // Split over two quoted strings.
      ["\\", `"\\n\\"${tail}\\"`],
      ["\\", `" +\\n    13\u2192\\"${tail}\\"`],
      ["", `' + '${tail}'`],
    ] as const)
      expect(disproven(head + escapes, { followers: [follower] })).toBeNull();
  });
});

describe("disproven: Sourcegraph git object", () => {
  const hex = createHash("sha1").update("object").digest("hex");
  const rule = "sourcegraph-access-token";

  it("drops a bare hex value that is a git object", () => {
    expect(disproven(hex, { rule, isGitObject: () => true })).toBe(
      "git_object",
    );
  });

  it("keeps it when it is no object, unknown or of another shape or rule", () => {
    for (const ctx of [
      { rule, isGitObject: () => false },
      { rule },
      { rule: "some-other-rule", isGitObject: () => true },
      {
        rule,
        isGitObject: () => {
          throw new Error("git");
        },
      },
    ])
      expect(disproven(hex, ctx)).toBeNull();
    expect(
      disproven(j("sgp_", hex), { rule, isGitObject: () => true }),
    ).toBeNull();
  });
});

describe("disproven: values that only look fake", () => {
  it("keeps them", () => {
    for (const v of [
      "preview-key",
      "test-token",
      githubToken("a".repeat(30)),
      githubToken("test".repeat(7) + "ab"),
    ])
      expect(disproven(v)).toBeNull();
  });
});
