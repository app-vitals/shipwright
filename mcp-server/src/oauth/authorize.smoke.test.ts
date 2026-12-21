import { describe, expect, test } from "bun:test";
import { createApp } from "../index.ts";
import { RESUME_COOKIE_NAME } from "./authorize.ts";
import {
  deriveSigningKey,
  SIGNING_KEY_VAR,
  signClientId,
  verifyAuthCode,
} from "./index.ts";

const key = deriveSigningKey({ [SIGNING_KEY_VAR]: "fixture-".repeat(6) });
const REDIRECT = "http://localhost:5555/callback";
const CHALLENGE = "A".repeat(43);
const clientId = signClientId(key, [REDIRECT]);

type Me = { status: number; body?: unknown };
function build(me: Me, now?: () => number) {
  const seen: Array<string | null> = [];
  const fakeFetch = (async (url: URL, init: RequestInit) => {
    expect(String(url)).toBe("http://metrics.test/metrics/me");
    seen.push(new Headers(init.headers).get("cookie"));
    return new Response(JSON.stringify(me.body ?? {}), { status: me.status });
  }) as unknown as typeof fetch;
  const app = createApp({
    token: "svc",
    oauth: {
      publicUrl: "https://mcp.example.com",
      signingKey: key,
      metricsUrl: "http://metrics.test",
      fetch: fakeFetch,
      now,
    },
  });
  return { app, seen };
}

const query = (o: Record<string, string> = {}) =>
  new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: "st-1",
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    ...o,
  }).toString();

const admin = {
  status: 200,
  body: {
    userId: "u1",
    email: "a@x.test",
    isPlatformAdmin: true,
    accounts: [],
  },
};
const member = {
  status: 200,
  body: {
    userId: "u2",
    email: "m@x.test",
    isPlatformAdmin: false,
    accounts: [],
  },
};

const bindingOf = (html: string) =>
  /name="binding" value="([0-9a-f]+)"/.exec(html)?.[1] ?? "";

const FORM = "application/x-www-form-urlencoded";

const cookieOf = (res: Response) =>
  (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

describe("GET /mcp/oauth/authorize", () => {
  test("no session parks the request and redirects to admin sign-in", async () => {
    const { app } = build({ status: 401 });
    const res = await app.request(`/mcp/oauth/authorize?${query()}`, {
      headers: { cookie: "sid=x" },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      `/admin/login?returnTo=${encodeURIComponent("/mcp/oauth/resume")}`,
    );
    expect(res.headers.get("set-cookie")).toContain(`${RESUME_COOKIE_NAME}=`);
    expect(res.headers.get("set-cookie")).toContain("HttpOnly");
  });

  test("non-admin gets the refusal page and no code", async () => {
    const { app } = build(member);
    const res = await app.request(`/mcp/oauth/authorize?${query()}`, {
      headers: { cookie: "sid=x" },
    });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("Only platform administrators");
    expect(res.headers.get("location")).toBeNull();
  });

  test("admin sees consent naming client and email, read-only", async () => {
    const { app, seen } = build(admin);
    const res = await app.request(`/mcp/oauth/authorize?${query()}`, {
      headers: { cookie: "sid=x" },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("localhost:5555");
    expect(html).toContain("a@x.test");
    expect(html).toContain("read-only");
    expect(seen).toEqual(["sid=x"]);
  });

  test("unregistered redirect_uri is shown as an error, never redirected", async () => {
    const { app } = build(admin);
    const res = await app.request(
      `/mcp/oauth/authorize?${query({ redirect_uri: "https://evil.example/cb" })}`,
      { headers: { cookie: "sid=x" } },
    );
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });

  test("missing PKCE challenge redirects with invalid_request", async () => {
    const { app } = build(admin);
    const res = await app.request(
      `/mcp/oauth/authorize?${query({ code_challenge: "" })}`,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("error=invalid_request");
  });

  test("metrics outage is a 502 page, not a code", async () => {
    const { app } = build({ status: 500 });
    const res = await app.request(`/mcp/oauth/authorize?${query()}`, {
      headers: { cookie: "sid=x" },
    });
    expect(res.status).toBe(502);
  });
});

describe("resume and consent round trip", () => {
  test("restores the original request and Allow issues a bound 60s code", async () => {
    const t0 = 1_800_000_000_000;
    const { app } = build({ status: 401 }, () => t0);
    const first = await app.request(`/mcp/oauth/authorize?${query()}`, {
      headers: { cookie: "sid=x" },
    });
    const parked = cookieOf(first);

    const { app: signedIn } = build(admin, () => t0 + 5_000);
    const headers = { cookie: `sid=x; ${parked}` };
    const resumed = await signedIn.request("/mcp/oauth/resume", { headers });
    expect(resumed.status).toBe(200);
    const resumedHtml = await resumed.text();
    expect(resumedHtml).toContain("a@x.test");

    const allow = await signedIn.request("/mcp/oauth/consent", {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: `decision=allow&binding=${bindingOf(resumedHtml)}`,
    });
    expect(allow.status).toBe(302);
    const loc = new URL(allow.headers.get("location") as string);
    expect(`${loc.origin}${loc.pathname}`).toBe(REDIRECT);
    expect(loc.searchParams.get("state")).toBe("st-1");
    const claims = verifyAuthCode(key, loc.searchParams.get("code") as string, {
      now: () => t0 + 5_000,
    });
    expect(claims).toMatchObject({
      userId: "u1",
      clientId,
      redirectUri: REDIRECT,
      codeChallenge: CHALLENGE,
    });
    expect(() =>
      verifyAuthCode(key, loc.searchParams.get("code") as string, {
        now: () => t0 + 66_000,
      }),
    ).toThrow();
  });

  test("Deny redirects with access_denied and no code", async () => {
    const { app } = build(admin);
    const first = await app.request(`/mcp/oauth/authorize?${query()}`, {
      headers: { cookie: "sid=x" },
    });
    const shown = first.clone();
    const res = await app.request("/mcp/oauth/consent", {
      method: "POST",
      headers: {
        cookie: `sid=x; ${cookieOf(first)}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: `decision=deny&binding=${bindingOf(await shown.text())}`,
    });
    const loc = new URL(res.headers.get("location") as string);
    expect(loc.searchParams.get("error")).toBe("access_denied");
    expect(loc.searchParams.get("code")).toBeNull();
  });

  test("a tampered cookie is rejected on resume and consent", async () => {
    const { app } = build(admin);
    const first = await app.request(`/mcp/oauth/authorize?${query()}`, {
      headers: { cookie: "sid=x" },
    });
    const bad = `${cookieOf(first)}x`;
    expect(
      (await app.request("/mcp/oauth/resume", { headers: { cookie: bad } }))
        .status,
    ).toBe(400);
    const post = await app.request("/mcp/oauth/consent", {
      method: "POST",
      headers: {
        cookie: bad,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "decision=allow",
    });
    expect(post.status).toBe(400);
    expect(post.headers.get("location")).toBeNull();
  });

  test("an expired cookie is rejected", async () => {
    const t0 = 1_800_000_000_000;
    const { app } = build(admin, () => t0);
    const first = await app.request(`/mcp/oauth/authorize?${query()}`, {
      headers: { cookie: "sid=x" },
    });
    const { app: later } = build(admin, () => t0 + 11 * 60_000);
    const res = await later.request("/mcp/oauth/resume", {
      headers: { cookie: cookieOf(first) },
    });
    expect(res.status).toBe(400);
  });

  test("consent without a parked cookie is refused", async () => {
    const { app } = build(admin);
    const res = await app.request("/mcp/oauth/consent", {
      method: "POST",
      headers: {
        cookie: "sid=x",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "decision=allow",
    });
    expect(res.status).toBe(400);
  });
});

describe("consent binding and code-issuing checks", () => {
  const park = async () => {
    const { app } = build({ status: 401 });
    const first = await app.request(`/mcp/oauth/authorize?${query()}`, {
      headers: { cookie: "sid=x" },
    });
    return cookieOf(first);
  };
  const post = (me: Me, cookie: string, body: string) =>
    build(me).app.request("/mcp/oauth/consent", {
      method: "POST",
      headers: { cookie, "content-type": FORM },
      body,
    });

  test("non-admin cannot mint a code at consent", async () => {
    const parked = await park();
    const res = await post(member, `sid=x; ${parked}`, "decision=allow");
    expect(res.status).toBe(403);
    expect(res.headers.get("location")).toBeNull();
    expect(await res.text()).not.toContain("code=");
  });

  test("no session cannot mint a code at consent", async () => {
    const parked = await park();
    const res = await post({ status: 401 }, `sid=x; ${parked}`, "decision=allow");
    expect(res.status).toBe(401);
    expect(res.headers.get("location")).toBeNull();
  });

  test("Allow without the binding field is refused", async () => {
    const parked = await park();
    const res = await post(admin, `sid=x; ${parked}`, "decision=allow");
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });

  test("a swapped parked request cannot reuse the shown consent page", async () => {
    const { app } = build(admin);
    const shown = await app.request(`/mcp/oauth/authorize?${query()}`, {
      headers: { cookie: "sid=x" },
    });
    const binding = bindingOf(await shown.text());
    // Attacker-initiated parallel /authorize overwrites the cookie.
    const swapped = await app.request(
      `/mcp/oauth/authorize?${query({ state: "attacker" })}`,
      { headers: { cookie: "sid=x" } },
    );
    const res = await app.request("/mcp/oauth/consent", {
      method: "POST",
      headers: { cookie: `sid=x; ${cookieOf(swapped)}`, "content-type": FORM },
      body: `decision=allow&binding=${binding}`,
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });
});

describe("consent page form-action CSP", () => {
  const HOSTED = "https://hosted.example.com/oauth/callback";
  const formAction = (res: Response) => {
    const csp = res.headers.get("content-security-policy") ?? "";
    const dir = csp.split(";").map((d) => d.trim().split(/\s+/));
    return dir.find((d) => d[0] === "form-action")?.slice(1) ?? [];
  };
  const permits = (sources: string[], target: string) =>
    sources.includes(new URL(target).origin);

  for (const uri of [HOSTED, REDIRECT]) {
    test(`allows ${new URL(uri).origin} and Allow/Deny redirects stay within it`, async () => {
      const cid = signClientId(key, [uri]);
      const q = query({ client_id: cid, redirect_uri: uri });
      const { app } = build(admin);
      const first = await app.request(`/mcp/oauth/authorize?${q}`, {
        headers: { cookie: "sid=x" },
      });
      expect(first.status).toBe(200);
      const sources = formAction(first);
      expect(sources).toContain("'self'");
      expect(sources).toContain(new URL(uri).origin);
      expect(first.headers.get("content-security-policy")).toContain(
        "default-src 'none'; style-src 'unsafe-inline'; form-action",
      );
      const html = await first.clone().text();
      for (const decision of ["allow", "deny"]) {
        const res = await app.request("/mcp/oauth/consent", {
          method: "POST",
          headers: {
            cookie: `sid=x; ${cookieOf(first)}`,
            "content-type": FORM,
          },
          body: `decision=${decision}&binding=${bindingOf(html)}`,
        });
        expect(res.status).toBe(302);
        expect(permits(sources, res.headers.get("location") as string)).toBe(
          true,
        );
      }
    });
  }

  test("refusal, error and expired pages keep form-action 'self' only", async () => {
    const { app: memberApp } = build(member);
    const refusal = await memberApp.request(`/mcp/oauth/authorize?${query()}`, {
      headers: { cookie: "sid=x" },
    });
    expect(refusal.status).toBe(403);
    const { app } = build(admin);
    const bad = await app.request(
      `/mcp/oauth/authorize?${query({ redirect_uri: "https://evil.example/cb" })}`,
      { headers: { cookie: "sid=x" } },
    );
    expect(bad.status).toBe(400);
    const expired = await app.request("/mcp/oauth/consent", {
      method: "POST",
      headers: { cookie: "sid=x", "content-type": FORM },
      body: "decision=allow&binding=x",
    });
    expect(expired.status).toBe(400);
    for (const res of [refusal, bad, expired]) {
      expect(formAction(res)).toEqual(["'self'"]);
    }
  });
});
