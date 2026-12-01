import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { applyShipwrightDefaults } from "./main.ts";

// Shipwright's composition root wires the coding admin extension into the
// platform boot. This tests that composition, so it stays with main.ts (Shipwright's
// composition root, not part of the platform).
const entrySource = await Bun.file(join(import.meta.dir, "main.ts")).text();

describe("main.ts composition root (coding)", () => {
  it("composes the platform with the coding extension and nothing else", () => {
    expect(entrySource).toContain('from "@app-vitals/agent-admin/admin-boot"');
    expect(entrySource).toContain('from "./coding/coding-admin-extension.ts"');
    expect(entrySource).toContain("startAdmin(adminExtensions)");
    expect(entrySource).toContain(
      "export const adminExtensions: readonly AdminExtension[] = [\n  codingAdminExtension,\n];",
    );
  });
});

describe("applyShipwrightDefaults (AGR-4.2)", () => {
  it("does not set a specialties dir (the coding specialty is code defaults)", () => {
    const env: Record<string, string | undefined> = {};
    applyShipwrightDefaults(env);
    expect(env.SHIPWRIGHT_SPECIALTIES_DIR).toBeUndefined();
  });

  it("defaults the default agent type to coding", () => {
    const env: Record<string, string | undefined> = {};
    applyShipwrightDefaults(env);
    expect(env.SHIPWRIGHT_DEFAULT_AGENT_TYPE).toBe("coding");
  });

  it("keeps an operator-set default agent type", () => {
    const env: Record<string, string | undefined> = {
      SHIPWRIGHT_DEFAULT_AGENT_TYPE: "specialist",
    };
    applyShipwrightDefaults(env);
    expect(env.SHIPWRIGHT_DEFAULT_AGENT_TYPE).toBe("specialist");
  });

  it("leaves the self-serve setting alone so a deployment without it keeps signup closed", () => {
    const env: Record<string, string | undefined> = {};
    applyShipwrightDefaults(env);
    expect(env.SHIPWRIGHT_SELF_SERVE_ENABLED).toBeUndefined();
    expect(env.SHIPWRIGHT_SELF_SERVE_AGENT_TYPE).toBeUndefined();
  });

  it("runs before startAdmin() in the entrypoint", () => {
    expect(
      entrySource.indexOf("applyShipwrightDefaults(process.env);"),
    ).toBeLessThan(entrySource.indexOf("startAdmin(adminExtensions)"));
    expect(
      entrySource.indexOf("applyShipwrightDefaults(process.env);"),
    ).toBeGreaterThan(entrySource.indexOf("if (import.meta.main)"));
  });
});
