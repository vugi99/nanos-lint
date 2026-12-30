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
    fetchLatestLuaLSVersionFromGitHub: (...args: unknown[]) =>
      mocks.fetchLatestLuaLSVersionFromGitHub(...args),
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
import {
  getCacheDir,
  getIsoWeek,
  readLuaLSMetadata,
  writeLuaLSMetadata,
} from "../../src/luals/cache.js";
import { DEFAULT_LUALS_VERSION, FALLBACK_LUALS_VERSION } from "../../src/luals/version.js";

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

    it("pins the default 3.x track and rewrites stale 4.x metadata so subsequent runs hit the fast path", async () => {
      const v4Dir = getCacheDir("4.0.0", tempDir);
      const v4Bin = path.join(v4Dir, getPlatformInfo("4.0.0").binaryRelativePath);
      fs.mkdirSync(path.dirname(v4Bin), { recursive: true });
      fs.writeFileSync(v4Bin, "v4-binary");
      fs.writeFileSync(path.join(v4Dir, ".complete"), "4.0.0");

      const v3Dir = getCacheDir(FALLBACK_LUALS_VERSION, tempDir);
      const v3Bin = path.join(v3Dir, getPlatformInfo(FALLBACK_LUALS_VERSION).binaryRelativePath);
      fs.mkdirSync(path.dirname(v3Bin), { recursive: true });
      fs.writeFileSync(v3Bin, "v3-binary");
      fs.writeFileSync(path.join(v3Dir, ".complete"), FALLBACK_LUALS_VERSION);

      writeLuaLSMetadata(
        {
          lastCheckedWeek: getIsoWeek(),
          latestVersion: "4.0.0",
          lastCheckedDate: "2026-12-30",
        },
        tempDir,
      );
      mocks.isBinaryValid.mockReturnValue(true);
      mocks.fetchLatestLuaLSVersionFromGitHub.mockResolvedValueOnce(FALLBACK_LUALS_VERSION);

      mocks.isBinaryValid.mockImplementation((p: string) => fs.existsSync(p));

      const resolved = await resolveLuaLSBinary(DEFAULT_LUALS_VERSION, { cacheDir: tempDir });
      expect(resolved).toBe(v3Bin);
      expect(mocks.fetchLatestLuaLSVersionFromGitHub).toHaveBeenCalledExactlyOnceWith(3);
      expect(readLuaLSMetadata(tempDir)?.latestVersion).toBe(FALLBACK_LUALS_VERSION);

      mocks.fetchLatestLuaLSVersionFromGitHub.mockClear();
      const second = await resolveLuaLSBinary(DEFAULT_LUALS_VERSION, { cacheDir: tempDir });
      expect(second).toBe(v3Bin);
      expect(mocks.fetchLatestLuaLSVersionFromGitHub).not.toHaveBeenCalled();
    });

    it("selects the highest compatible cached version even when directory order is unsorted", async () => {
      const makeCached = (version: string): string => {
        const dir = getCacheDir(version, tempDir);
        const bin = path.join(dir, getPlatformInfo(version).binaryRelativePath);
        fs.mkdirSync(path.dirname(bin), { recursive: true });
        fs.writeFileSync(bin, version);
        fs.writeFileSync(path.join(dir, ".complete"), version);
        return bin;
      };
      makeCached("3.18.0");
      const newerBin = makeCached(FALLBACK_LUALS_VERSION);
      writeLuaLSMetadata(
        {
          lastCheckedWeek: getIsoWeek(),
          latestVersion: "3.99.0-missing",
          lastCheckedDate: "2026-12-30",
        },
        tempDir,
      );

      const origReaddir = fs.readdirSync;
      vi.spyOn(fs, "readdirSync").mockImplementation((...args) => {
        if (String(args[0]) === tempDir) {
          const entries = origReaddir(
            ...(args as Parameters<typeof fs.readdirSync>),
          ) as unknown as fs.Dirent[];
          return [...entries].sort((a, b) => a.name.localeCompare(b.name)) as never;
        }
        return origReaddir(...(args as Parameters<typeof fs.readdirSync>));
      });

      mocks.isBinaryValid.mockImplementation((p: string) => fs.existsSync(p));

      const resolved = await resolveLuaLSBinary(DEFAULT_LUALS_VERSION, { cacheDir: tempDir });
      expect(resolved).toBe(newerBin);
      expect(mocks.fetchLatestLuaLSVersionFromGitHub).not.toHaveBeenCalled();
    });

    it("warns and ignores current-week metadata when explicit latest is padded or resolves to 4.x", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      writeLuaLSMetadata(
        {
          lastCheckedWeek: getIsoWeek(),
          latestVersion: "4.0.0",
          lastCheckedDate: "2026-12-30",
        },
        tempDir,
      );
      mocks.fetchLatestLuaLSVersionFromGitHub.mockResolvedValueOnce("4.0.0");
      mocks.downloadAndExtractLuaLS.mockResolvedValueOnce("/mock/4.0.0/lua-language-server");

      const resolved = await resolveLuaLSBinary(" latest ", { cacheDir: tempDir });
      expect(resolved).toBe("/mock/4.0.0/lua-language-server");
      expect(mocks.fetchLatestLuaLSVersionFromGitHub).toHaveBeenCalledWith(undefined);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("outside the supported 3.x"));
      expect(readLuaLSMetadata(tempDir)?.latestVersion).toBe("4.0.0");
      warnSpy.mockRestore();
    });

    it("normalizes mixed-case 3.X and whitespace-only selectors to the default 3.x track", async () => {
      mocks.fetchLatestLuaLSVersionFromGitHub.mockResolvedValueOnce("3.19.4");
      mocks.downloadAndExtractLuaLS.mockResolvedValueOnce("/mock/3.19.4/lua-language-server");
      await resolveLuaLSBinary(" 3.X ", { cacheDir: tempDir });
      expect(mocks.fetchLatestLuaLSVersionFromGitHub).toHaveBeenCalledWith(3);
      expect(readLuaLSMetadata(tempDir)?.latestVersion).toBe("3.19.4");

      mocks.fetchLatestLuaLSVersionFromGitHub.mockClear();
      const v3Dir = getCacheDir("3.19.4", tempDir);
      const v3Bin = path.join(v3Dir, getPlatformInfo("3.19.4").binaryRelativePath);
      fs.mkdirSync(path.dirname(v3Bin), { recursive: true });
      fs.writeFileSync(v3Bin, "v3");
      fs.writeFileSync(path.join(v3Dir, ".complete"), "3.19.4");

      const resolved = await resolveLuaLSBinary("   ", { cacheDir: tempDir });
      expect(resolved).toBe(v3Bin);
      expect(mocks.fetchLatestLuaLSVersionFromGitHub).not.toHaveBeenCalled();
    });

    it("passes supported major 3 to GitHub lookup on default track and warns on explicit 4.x", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      mocks.fetchLatestLuaLSVersionFromGitHub.mockResolvedValueOnce("3.19.4");
      mocks.downloadAndExtractLuaLS.mockResolvedValueOnce("/mock/3.19.4/lua-language-server");
      await resolveLuaLSBinary(undefined, { cacheDir: tempDir });
      expect(mocks.fetchLatestLuaLSVersionFromGitHub).toHaveBeenCalledWith(3);

      mocks.execFileAsync.mockResolvedValueOnce({ stdout: "\n", stderr: "" });
      mocks.downloadAndExtractLuaLS.mockResolvedValueOnce("/mock/4.0.0/lua-language-server");
      await resolveLuaLSBinary("4.0.0", { cacheDir: tempDir });
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("outside the supported 3.x"));
      warnSpy.mockRestore();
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
