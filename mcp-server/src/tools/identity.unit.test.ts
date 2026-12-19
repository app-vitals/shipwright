import { describe, expect, test } from "bun:test";
import { OWNER_ME_REFUSED, resolveOwner } from "./identity.ts";

describe("resolveOwner", () => {
  test('"me" resolves to the signed-in email', () => {
    const identity = { kind: "user", userId: "u1", email: "a@example.com", admin: true } as const;
    expect(resolveOwner({ identity }, "me")).toBe("a@example.com");
  });
  test('"me" is refused for the service identity and with no identity', () => {
    expect(() => resolveOwner({ identity: { kind: "service" } }, "me")).toThrow(OWNER_ME_REFUSED);
    expect(() => resolveOwner({}, "me")).toThrow(OWNER_ME_REFUSED);
  });
  test("other values pass through", () => {
    expect(resolveOwner({ identity: { kind: "service" } }, "b@example.com")).toBe("b@example.com");
  });
});
