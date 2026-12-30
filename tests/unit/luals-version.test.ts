import { describe, it, expect, vi } from "vitest";
import {
  DEFAULT_LUALS_VERSION,
  FALLBACK_LUALS_VERSION,
  SUPPORTED_LUALS_MAJOR,
  compareLuaLSVersions,
  fetchLatestLuaLSVersionFromGitHub,
  parseLuaLSMajor,
  parseLuaLSMajorSelector,
  resolveLuaLSVersion,
  warnIfUnsupportedLuaLSVersion,
} from "../../src/luals.js";

describe("LuaLS major-version track selection (#108)", () => {
  it("parses majors, selectors, compares semver, and warns on unsupported majors", () => {
    expect(DEFAULT_LUALS_VERSION).toBe("3.x");
    expect(SUPPORTED_LUALS_MAJOR).toBe(3);
    expect(parseLuaLSMajor("v3.19.4")).toBe(3);
    expect(parseLuaLSMajor("4.0.0-rc1")).toBe(4);
    expect(parseLuaLSMajor("alpha.1")).toBeNull();
    expect(parseLuaLSMajorSelector("3.x")).toBe(3);
    expect(parseLuaLSMajorSelector("4.X")).toBe(4);
    expect(parseLuaLSMajorSelector("0.x")).toBeNull();
    expect(parseLuaLSMajorSelector("latest")).toBeNull();
    expect(compareLuaLSVersions("3.20.0", "3.19.4")).toBeGreaterThan(0);
    expect(compareLuaLSVersions("4.0.0", "3.99.99")).toBeGreaterThan(0);
    expect(compareLuaLSVersions("3.19.4", "3.19.4")).toBe(0);
    expect(compareLuaLSVersions("3.19.4", "3.19.4-rc1")).toBeGreaterThan(0);
    expect(compareLuaLSVersions("3.19.4-rc1", "3.19.4")).toBeLessThan(0);
    expect(compareLuaLSVersions("3.19.4-beta.10", "3.19.4-beta.2")).toBeGreaterThan(0);
    expect(compareLuaLSVersions("4.0.0", "4.0.0-beta.1")).toBeGreaterThan(0);
    expect(compareLuaLSVersions("v3.19.4", "3.20.0")).toBeLessThan(0);
    expect(compareLuaLSVersions("v3.19.4", "3.19.4")).toBe(0);
    expect(compareLuaLSVersions("alpha", "beta")).toBeLessThan(0);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    warnIfUnsupportedLuaLSVersion("3.19.4");
    expect(warnSpy).not.toHaveBeenCalled();
    warnIfUnsupportedLuaLSVersion("4.0.0");
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("outside the supported 3.x"));
    warnSpy.mockRestore();
  });

  it("filters GitHub releases to the requested major version and ignores drafts/prereleases", async () => {
    const originalFetch = globalThis.fetch;
    const requestedUrls: string[] = [];
    globalThis.fetch = vi.fn().mockImplementation((url: string | URL | Request) => {
      requestedUrls.push(String(url));
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => [
          { tag_name: "v4.1.0", draft: false, prerelease: false },
          { tag_name: "v4.0.0", draft: false, prerelease: false },
          { tag_name: "v3.20.0-rc1", draft: false, prerelease: true },
          { tag_name: "v3.20.0", draft: true, prerelease: false },
          { tag_name: 123, draft: false, prerelease: false },
          { tag_name: "v3.19.4", draft: false, prerelease: false },
          { tag_name: "v3.19.10", draft: false, prerelease: false },
        ],
      });
    });

    try {
      await expect(fetchLatestLuaLSVersionFromGitHub(3)).resolves.toBe("3.19.10");
      await expect(resolveLuaLSVersion()).resolves.toBe("3.19.10");
      await expect(resolveLuaLSVersion("3.x")).resolves.toBe("3.19.10");
      await expect(resolveLuaLSVersion("4.x")).resolves.toBe("4.1.0");
      await expect(resolveLuaLSVersion("5.x")).rejects.toThrow(/Could not resolve/);
      expect(
        requestedUrls.every((u) =>
          u.endsWith("/repos/LuaLS/lua-language-server/releases?per_page=100"),
        ),
      ).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("resolves explicit latest via releases/latest and falls back on invalid major-list payload", async () => {
    const originalFetch = globalThis.fetch;
    const requestedUrls: string[] = [];
    globalThis.fetch = vi.fn().mockImplementation((url: string | URL | Request) => {
      requestedUrls.push(String(url));
      if (String(url).endsWith("/releases/latest")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ tag_name: "v4.0.0" }),
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ not: "an array" }) });
    });

    try {
      await expect(resolveLuaLSVersion("latest")).resolves.toBe("4.0.0");
      await expect(resolveLuaLSVersion(" latest ")).resolves.toBe("4.0.0");
      await expect(resolveLuaLSVersion("3.x")).resolves.toBe(FALLBACK_LUALS_VERSION);
      await expect(resolveLuaLSVersion(" 3.X ")).resolves.toBe(FALLBACK_LUALS_VERSION);
      await expect(resolveLuaLSVersion("   ")).resolves.toBe(FALLBACK_LUALS_VERSION);
      expect(requestedUrls[0]).toContain("/releases/latest");
      expect(requestedUrls[1]).toContain("/releases/latest");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
