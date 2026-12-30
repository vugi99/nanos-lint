import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  execFileSync: vi.fn(),
  assertValidLuaLSBinary: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: (...args: unknown[]) => mocks.execFileSync(...args),
  };
});

vi.mock("../../src/luals/validation.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/luals/validation.js")>();
  return {
    ...actual,
    assertValidLuaLSBinary: (...args: unknown[]) => mocks.assertValidLuaLSBinary(...args),
  };
});

import { resolveOfflineLuaLS, validateOfflineBinary } from "../../src/luals/offline.js";

describe("offline binary validation and normalization", () => {
  let cacheDir: string;

  beforeEach(() => {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "nanos-offline-val-"));
    mocks.execFileSync.mockReset();
    mocks.assertValidLuaLSBinary.mockReset().mockImplementation((p: string) => p);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  it("rejects mismatched major versions for 3.x, empty default, and <major>.x tracks", () => {
    mocks.execFileSync.mockReturnValue("4.0.0\n");
    expect(() => validateOfflineBinary("/bin/luals", "3.x")).toThrow("does not match");
    expect(() => validateOfflineBinary("/bin/luals", "")).toThrow("does not match");

    mocks.execFileSync.mockReturnValue("3.19.4\n");
    expect(() => validateOfflineBinary("/bin/luals", "4.x")).toThrow("does not match");

    mocks.execFileSync.mockReturnValue("unknown\n");
    expect(() => validateOfflineBinary("/bin/luals", "3.x")).toThrow("does not match");
  });

  it("warns on unsupported offline binaries for 4.x and latest, and accepts matching 3.X", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    mocks.execFileSync.mockReturnValue("3.19.4\n");
    expect(validateOfflineBinary("/bin/luals", " 3.X ")).toBe("/bin/luals");
    expect(validateOfflineBinary("/bin/luals", "v3.19.4")).toBe("/bin/luals");
    expect(warnSpy).not.toHaveBeenCalled();

    mocks.execFileSync.mockReturnValue("4.0.0\n");
    expect(validateOfflineBinary("/bin/luals", "4.x")).toBe("/bin/luals");
    expect(validateOfflineBinary("/bin/luals", " latest ")).toBe("/bin/luals");
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("outside the supported 3.x"));

    warnSpy.mockClear();
    mocks.execFileSync.mockReturnValue("unknown\n");
    expect(validateOfflineBinary("/bin/luals", "latest")).toBe("/bin/luals");
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("normalizes empty, 3.X, and padded latest selectors and enforces major checks on PATH", () => {
    mocks.execFileSync.mockImplementation((cmd: string, args: string[]) => {
      if (args[0] === "--version") return "4.0.0\n";
      if (cmd === "which" || cmd === "where.exe") return "/usr/bin/lua-language-server\n";
      throw new Error(`unexpected ${cmd}`);
    });

    expect(() => resolveOfflineLuaLS("", cacheDir)).toThrow("does not match requested version 3.x");
    expect(() => resolveOfflineLuaLS("   ", cacheDir)).toThrow(
      "does not match requested version 3.x",
    );

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(resolveOfflineLuaLS(" latest ", cacheDir)).toBe("/usr/bin/lua-language-server");
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("outside the supported 3.x"));

    mocks.execFileSync.mockImplementation(() => {
      throw new Error("not found");
    });
    expect(() => resolveOfflineLuaLS(" 3.X ", cacheDir)).toThrow("for 3.x");
    try {
      resolveOfflineLuaLS(" 3.X ", cacheDir);
      expect.unreachable("Expected resolveOfflineLuaLS to throw");
    } catch (err) {
      expect(err).toMatchObject({
        code: "ERR_LUALS_OFFLINE",
        message: expect.stringContaining("for 3.x"),
        remedy: expect.stringContaining("nanos-lint warmup'"),
      });
    }
  });
});
