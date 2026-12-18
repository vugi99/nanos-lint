import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const mocks = vi.hoisted(() => ({
  execFileAsync: vi.fn(),
  downloadAndExtractLuaLS: vi.fn(),
  fetchLatestLuaLSVersionFromGitHub: vi.fn(),
  isBinaryValid: vi.fn(),
  assertValidLuaLSBinary: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const execFile = Object.assign(vi.fn(), {
    [promisify.custom]: (...args: unknown[]) => mocks.execFileAsync(...args),
  });
  return { ...actual, execFile };
});

vi.mock("../../src/luals/download.js", () => ({
  downloadAndExtractLuaLS: (...args: unknown[]) => mocks.downloadAndExtractLuaLS(...args),
}));

vi.mock("../../src/luals/version.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/luals/version.js")>();
  return {
    ...actual,
    fetchLatestLuaLSVersionFromGitHub: () => mocks.fetchLatestLuaLSVersionFromGitHub(),
  };
});

vi.mock("../../src/luals/validation.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/luals/validation.js")>();
  return {
    ...actual,
    isBinaryValid: (...args: unknown[]) => mocks.isBinaryValid(...args),
    assertValidLuaLSBinary: (...args: unknown[]) => mocks.assertValidLuaLSBinary(...args),
  };
});

import { resolveLuaLSBinary, runLuaLSCheck } from "../../src/luals/runner.js";
import { getPlatformInfo } from "../../src/luals/platform.js";
import { getCacheDir } from "../../src/luals/cache.js";
import { FALLBACK_LUALS_VERSION } from "../../src/luals/version.js";

describe("luals runner unit coverage", () => {
  let tempDir: string;
  let originalLualsBin: string | undefined;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nanos-runner-unit-"));
    originalLualsBin = process.env.LUALS_BIN;
    delete process.env.LUALS_BIN;
    mocks.execFileAsync.mockReset();
    mocks.downloadAndExtractLuaLS.mockReset();
    mocks.fetchLatestLuaLSVersionFromGitHub.mockReset();
    mocks.isBinaryValid.mockReset().mockReturnValue(true);
    mocks.assertValidLuaLSBinary.mockReset().mockImplementation((p: string) => p);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalLualsBin !== undefined) {
      process.env.LUALS_BIN = originalLualsBin;
    } else {
      delete process.env.LUALS_BIN;
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (err) {
      void err;
    }
  });

  describe("resolveLuaLSBinary", () => {
    it("returns a valid binary found on PATH for an explicit version", async () => {
      const fakeBin = path.join(tempDir, "lua-language-server");
      fs.writeFileSync(fakeBin, "binary");
      mocks.execFileAsync.mockResolvedValueOnce({ stdout: `${fakeBin}\n`, stderr: "" });

      const resolved = await resolveLuaLSBinary("3.19.4", { cacheDir: tempDir });
      expect(resolved).toBe(fakeBin);
      expect(mocks.downloadAndExtractLuaLS).not.toHaveBeenCalled();
    });

    it("handles marker read and corrupted cache removal failures on explicit version", async () => {
      const version = "3.19.4";
      const info = getPlatformInfo(version);
      const cachedDir = getCacheDir(version, tempDir);
      const cachedBin = path.join(cachedDir, info.binaryRelativePath);
      const marker = path.join(cachedDir, ".complete");
      fs.mkdirSync(path.dirname(cachedBin), { recursive: true });
      fs.writeFileSync(cachedBin, "corrupt");
      fs.writeFileSync(marker, version);

      const origRead = fs.readFileSync;
      vi.spyOn(fs, "readFileSync").mockImplementation((...args) => {
        if (String(args[0]) === marker) throw new Error("marker EIO");
        return origRead(...(args as Parameters<typeof fs.readFileSync>));
      });
      const origRm = fs.rmSync;
      vi.spyOn(fs, "rmSync").mockImplementation((...args) => {
        if (String(args[0]) === cachedDir) throw new Error("rm EBUSY");
        return origRm(...(args as Parameters<typeof fs.rmSync>));
      });
      mocks.execFileAsync.mockRejectedValueOnce("which failed");
      mocks.downloadAndExtractLuaLS.mockRejectedValueOnce(new Error("HTTP 500"));

      await expect(resolveLuaLSBinary(version, { cacheDir: tempDir })).rejects.toMatchObject({
        code: "ERR_LUALS_CORRUPTED_CACHE",
        message: expect.stringContaining("verify your network connection"),
      });
    });

    it("wraps falsy and non-Error download failures when explicit cache was corrupted", async () => {
      const version = "3.19.4";
      const info = getPlatformInfo(version);
      const cachedDir = getCacheDir(version, tempDir);
      const cachedBin = path.join(cachedDir, info.binaryRelativePath);
      fs.mkdirSync(path.dirname(cachedBin), { recursive: true });
      fs.writeFileSync(cachedBin, "corrupt");

      mocks.execFileAsync.mockResolvedValueOnce({ stdout: "\n", stderr: "" });
      mocks.downloadAndExtractLuaLS.mockRejectedValueOnce("");

      await expect(resolveLuaLSBinary(version, { cacheDir: tempDir })).rejects.toMatchObject({
        code: "ERR_LUALS_CORRUPTED_CACHE",
      });

      fs.mkdirSync(path.dirname(cachedBin), { recursive: true });
      fs.writeFileSync(cachedBin, "corrupt");
      mocks.execFileAsync.mockResolvedValueOnce({ stdout: "\n", stderr: "" });
      mocks.downloadAndExtractLuaLS.mockRejectedValueOnce("ENOTFOUND github.com");

      await expect(resolveLuaLSBinary(version, { cacheDir: tempDir })).rejects.toMatchObject({
        code: "ERR_LUALS_CORRUPTED_CACHE",
        message: expect.stringContaining("while offline"),
      });
    });

    it("falls back to PATH for latest version when GitHub lookup fails", async () => {
      const fakeBin = path.join(tempDir, "lua-language-server");
      fs.writeFileSync(fakeBin, "binary");
      mocks.fetchLatestLuaLSVersionFromGitHub.mockResolvedValueOnce(null);
      mocks.execFileAsync.mockResolvedValueOnce({ stdout: `${fakeBin}\n`, stderr: "" });

      const resolved = await resolveLuaLSBinary("latest", { cacheDir: tempDir });
      expect(resolved).toBe(fakeBin);
    });

    it("throws ERR_LUALS_CORRUPTED_CACHE when latest cached binary is corrupted and download fails", async () => {
      const version = FALLBACK_LUALS_VERSION;
      const info = getPlatformInfo(version);
      const targetDir = getCacheDir(version, tempDir);
      const targetBin = path.join(targetDir, info.binaryRelativePath);
      fs.mkdirSync(path.dirname(targetBin), { recursive: true });
      fs.writeFileSync(targetBin, "corrupt");
      mocks.isBinaryValid.mockReturnValue(false);

      mocks.fetchLatestLuaLSVersionFromGitHub.mockResolvedValueOnce(null);
      mocks.execFileAsync.mockRejectedValueOnce("not in PATH");
      mocks.downloadAndExtractLuaLS.mockRejectedValueOnce(new Error("fetch failed"));

      await expect(resolveLuaLSBinary("latest", { cacheDir: tempDir })).rejects.toMatchObject({
        code: "ERR_LUALS_CORRUPTED_CACHE",
        message: expect.stringContaining("while offline"),
      });

      mocks.fetchLatestLuaLSVersionFromGitHub.mockResolvedValueOnce(version);
      mocks.downloadAndExtractLuaLS.mockRejectedValueOnce(new Error("server error"));

      await expect(resolveLuaLSBinary("latest", { cacheDir: tempDir })).rejects.toMatchObject({
        code: "ERR_LUALS_CORRUPTED_CACHE",
        message: expect.stringContaining("verify your network connection"),
      });
    });
  });

  describe("runLuaLSCheck", () => {
    it("throws ERR_LUALS_LOG_DIR when log directory cannot be created", async () => {
      const target = path.join(tempDir, "test.lua");
      const config = path.join(tempDir, ".luarc.json");
      fs.writeFileSync(target, "local x = 1\n");
      fs.writeFileSync(config, "{}");

      const origMkdir = fs.mkdirSync;
      vi.spyOn(fs, "mkdirSync").mockImplementation((...args) => {
        if (String(args[0]).includes(`${path.sep}log-`)) throw new Error("ENOSPC");
        return origMkdir(...(args as Parameters<typeof fs.mkdirSync>));
      });

      await expect(
        runLuaLSCheck(target, config, { lualsBin: "/fake/luals" }),
      ).rejects.toMatchObject({
        code: "ERR_LUALS_LOG_DIR",
      });
    });

    it("handles invalid JSON diagnostic output and unlink failures", async () => {
      const target = path.join(tempDir, "test.lua");
      const config = path.join(tempDir, ".luarc.json");
      fs.writeFileSync(target, "local x = 1\n");
      fs.writeFileSync(config, "{}");

      let capturedOutPath = "";
      let capturedLogDir = "";
      mocks.execFileAsync.mockImplementationOnce(async (_bin: string, args: string[]) => {
        capturedOutPath = args.find((a) => a.startsWith("--check_out_path="))!.split("=")[1]!;
        capturedLogDir = args.find((a) => a.startsWith("--logpath="))!.split("=")[1]!;
        fs.writeFileSync(capturedOutPath, "{ not-valid-json");
        throw "non-error exit";
      });

      const origUnlink = fs.unlinkSync;
      vi.spyOn(fs, "unlinkSync").mockImplementation((...args) => {
        if (String(args[0]) === capturedOutPath) throw new Error("EPERM unlink");
        return origUnlink(...(args as Parameters<typeof fs.unlinkSync>));
      });

      try {
        await expect(
          runLuaLSCheck(target, config, { lualsBin: "/fake/luals" }),
        ).rejects.toMatchObject({
          code: "ERR_LUALS_EXECUTION",
          message: expect.stringContaining("non-error exit"),
        });
      } finally {
        vi.restoreAllMocks();
        if (capturedOutPath) fs.rmSync(capturedOutPath, { force: true });
        if (capturedLogDir) fs.rmSync(capturedLogDir, { recursive: true, force: true });
      }
    });

    it("tolerates realpathSync.native and log directory cleanup failures on single-file check", async () => {
      const target = path.join(tempDir, "test.lua");
      const other = path.join(tempDir, "other.lua");
      const config = path.join(tempDir, ".luarc.json");
      fs.writeFileSync(target, "local x = 1\n");
      fs.writeFileSync(other, "local y = 2\n");
      fs.writeFileSync(config, "{}");

      let capturedLogDir = "";
      mocks.execFileAsync.mockImplementationOnce(async (_bin: string, args: string[]) => {
        const outPath = args.find((a) => a.startsWith("--check_out_path="))!.split("=")[1]!;
        capturedLogDir = args.find((a) => a.startsWith("--logpath="))!.split("=")[1]!;
        const report = {
          [pathToFileURL(target).href]: [
            {
              code: "unused-local",
              message: "Unused",
              severity: 2,
              range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } },
            },
          ],
          [pathToFileURL(other).href]: [
            {
              code: "unused-local",
              message: "Unused",
              severity: 1,
              range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } },
            },
          ],
        };
        fs.writeFileSync(outPath, JSON.stringify(report));
        return { stdout: "", stderr: "" };
      });

      vi.spyOn(fs.realpathSync, "native").mockImplementation(() => {
        throw new Error("realpath unsupported");
      });
      const origRm = fs.rmSync;
      vi.spyOn(fs, "rmSync").mockImplementation((...args) => {
        if (String(args[0]) === capturedLogDir) throw new Error("EBUSY log dir");
        return origRm(...(args as Parameters<typeof fs.rmSync>));
      });

      try {
        const result = await runLuaLSCheck(target, config, { lualsBin: "/fake/luals" });
        expect(result.passed).toBe(false);
        expect(result.totalWarnings).toBe(1);
        expect(result.totalErrors).toBe(0);
      } finally {
        vi.restoreAllMocks();
        if (capturedLogDir) fs.rmSync(capturedLogDir, { recursive: true, force: true });
      }
    });
  });
});
