import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

const mocks = vi.hoisted(() => ({
  execFileAsync: vi.fn(),
  validateArchiveMembers: vi.fn(),
  isBinaryValid: vi.fn(),
  guardedFetch: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const execFile = Object.assign(vi.fn(), {
    [promisify.custom]: (...args: unknown[]) => mocks.execFileAsync(...args),
  });
  return { ...actual, execFile };
});

vi.mock("../../src/luals/validation.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/luals/validation.js")>();
  return {
    ...actual,
    validateArchiveMembers: (...args: unknown[]) => mocks.validateArchiveMembers(...args),
    isBinaryValid: (...args: unknown[]) => mocks.isBinaryValid(...args),
  };
});

vi.mock("../../src/download-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/download-guard.js")>();
  return {
    ...actual,
    guardedFetch: (...args: unknown[]) => mocks.guardedFetch(...args),
  };
});

import { downloadAndExtractLuaLS } from "../../src/luals/download.js";
import { getPlatformInfo } from "../../src/luals/platform.js";

function webStreamResponse(chunks: Uint8Array[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-length": String(chunks.reduce((sum, c) => sum + c.byteLength, 0)),
    },
  });
}

describe("luals download unit coverage", () => {
  const version = "3.19.4";
  const info = getPlatformInfo(version);
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nanos-download-unit-"));
    mocks.execFileAsync.mockReset().mockResolvedValue({ stdout: "", stderr: "" });
    mocks.validateArchiveMembers.mockReset().mockResolvedValue(undefined);
    mocks.isBinaryValid.mockReset().mockReturnValue(true);
    mocks.guardedFetch.mockReset().mockImplementation(async () => ({
      ok: true,
      response: webStreamResponse([new Uint8Array([1, 2, 3, 4])]),
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (err) {
      void err;
    }
  });

  function mockExtractWith(writer: (extractDir: string) => void): void {
    mocks.execFileAsync.mockImplementationOnce(async (_cmd: string, args: string[]) => {
      const cIdx = args.indexOf("-C");
      const extractDir = args[cIdx + 1]!;
      writer(extractDir);
      return { stdout: "", stderr: "" };
    });
  }

  it("wraps unexpected stream errors during download", async () => {
    const destDir = path.join(tempDir, "dest");
    const brokenStream = new Readable({
      read() {
        this.destroy(new Error("connection reset"));
      },
    });
    mocks.guardedFetch.mockResolvedValueOnce({
      ok: true,
      response: { ok: true, status: 200, headers: new Headers(), body: brokenStream },
    });

    await expect(
      downloadAndExtractLuaLS(version, destDir, { reuseExisting: false }),
    ).rejects.toMatchObject({
      code: "ERR_LUALS_DOWNLOAD",
      message: expect.stringContaining("connection reset"),
    });
  });

  it("rethrows tar failure on non-Windows and uses PowerShell fallback on Windows", async () => {
    const destDir = path.join(tempDir, "dest-tar");
    mocks.execFileAsync.mockRejectedValue(new Error("tar failed"));

    await expect(
      downloadAndExtractLuaLS(version, destDir, { reuseExisting: false }),
    ).rejects.toThrow("tar failed");

    if (process.platform === "win32") {
      expect(mocks.execFileAsync).toHaveBeenCalledTimes(2);
    } else {
      const platSpy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      const archSpy = vi.spyOn(process, "arch", "get").mockReturnValue("x64");
      try {
        mocks.execFileAsync.mockReset();
        mocks.execFileAsync
          .mockRejectedValueOnce(new Error("tar failed"))
          .mockRejectedValueOnce(new Error("powershell failed"));
        await expect(
          downloadAndExtractLuaLS(version, path.join(tempDir, "dest-win"), {
            reuseExisting: false,
          }),
        ).rejects.toThrow("powershell failed");
      } finally {
        platSpy.mockRestore();
        archSpy.mockRestore();
      }
    }
  });

  it("rejects when extracted binary is missing, a directory, too small, or invalid", async () => {
    mockExtractWith(() => {
      // leave extraction directory empty
    });
    await expect(
      downloadAndExtractLuaLS(version, path.join(tempDir, "missing"), { reuseExisting: false }),
    ).rejects.toMatchObject({ code: "ERR_LUALS_EXTRACT" });

    mockExtractWith((dir) => {
      fs.mkdirSync(path.join(dir, info.binaryRelativePath), { recursive: true });
    });
    await expect(
      downloadAndExtractLuaLS(version, path.join(tempDir, "isdir"), { reuseExisting: false }),
    ).rejects.toMatchObject({
      code: "ERR_LUALS_EXTRACT",
      message: expect.stringContaining("not a regular file"),
    });

    mockExtractWith((dir) => {
      const bin = path.join(dir, info.binaryRelativePath);
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      fs.writeFileSync(bin, Buffer.alloc(100));
    });
    await expect(
      downloadAndExtractLuaLS(version, path.join(tempDir, "small"), { reuseExisting: false }),
    ).rejects.toMatchObject({ code: "ERR_LUALS_EXTRACT" });

    mockExtractWith((dir) => {
      const bin = path.join(dir, info.binaryRelativePath);
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      fs.writeFileSync(bin, Buffer.alloc(100_005));
    });
    mocks.isBinaryValid.mockReturnValueOnce(false);
    await expect(
      downloadAndExtractLuaLS(version, path.join(tempDir, "invalid"), { reuseExisting: false }),
    ).rejects.toMatchObject({ code: "ERR_LUALS_INVALID_BINARY" });
  });

  it("rejects when extracted binary realpath escapes extraction directory", async () => {
    const destDir = path.join(tempDir, "escape");
    const outsidePath = path.join(tempDir, "outside-bin");
    fs.writeFileSync(outsidePath, "x");

    let createdBin = "";
    mockExtractWith((dir) => {
      createdBin = path.join(dir, info.binaryRelativePath);
      fs.mkdirSync(path.dirname(createdBin), { recursive: true });
      fs.writeFileSync(createdBin, Buffer.alloc(100_005));
    });
    const origRealpath = fs.realpathSync;
    vi.spyOn(fs, "realpathSync").mockImplementation((...args) => {
      if (String(args[0]) === createdBin) return outsidePath;
      return origRealpath(...(args as Parameters<typeof fs.realpathSync>));
    });

    await expect(
      downloadAndExtractLuaLS(version, destDir, { reuseExisting: false }),
    ).rejects.toMatchObject({
      code: "ERR_LUALS_EXTRACT",
      message: expect.stringContaining("escapes extraction directory"),
    });
  });

  it("handles marker read error, stale dir removal error, unlink/chmod errors, and concurrent promotion", async () => {
    const destDir = path.join(tempDir, "race");
    const destBin = path.join(destDir, info.binaryRelativePath);
    const marker = path.join(destDir, ".complete");
    fs.mkdirSync(path.dirname(destBin), { recursive: true });
    fs.writeFileSync(destBin, Buffer.alloc(100_005));
    fs.writeFileSync(marker, version);

    const origRead = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementation((...args) => {
      if (String(args[0]) === marker) throw new Error("marker EIO");
      return origRead(...(args as Parameters<typeof fs.readFileSync>));
    });

    let failedTempDir = "";
    const origRm = fs.rmSync;
    vi.spyOn(fs, "rmSync").mockImplementation((...args) => {
      const target = String(args[0]);
      if (target === destDir) throw new Error("stale dir rm EBUSY");
      if (target.includes(".tmp-")) {
        failedTempDir = target;
        throw new Error("temp dir rm EBUSY");
      }
      return origRm(...(args as Parameters<typeof fs.rmSync>));
    });

    const origUnlink = fs.unlinkSync;
    vi.spyOn(fs, "unlinkSync").mockImplementation((...args) => {
      if (String(args[0]).endsWith(info.assetName)) throw new Error("archive unlink EBUSY");
      return origUnlink(...(args as Parameters<typeof fs.unlinkSync>));
    });

    if (process.platform !== "win32") {
      vi.spyOn(fs, "chmodSync").mockImplementation(() => {
        throw new Error("chmod EPERM");
      });
    }

    mockExtractWith((dir) => {
      const bin = path.join(dir, info.binaryRelativePath);
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      fs.writeFileSync(bin, Buffer.alloc(100_005));
    });

    vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      fs.mkdirSync(path.dirname(destBin), { recursive: true });
      fs.writeFileSync(destBin, Buffer.alloc(100_005));
      throw new Error("EEXIST concurrent promotion");
    });

    try {
      const result = await downloadAndExtractLuaLS(version, destDir, {
        reuseExisting: true,
        cacheDir: path.join(tempDir, "empty-cache"),
      });
      expect(result).toBe(destBin);
    } finally {
      vi.restoreAllMocks();
      if (failedTempDir) fs.rmSync(failedTempDir, { recursive: true, force: true });
    }
  });
});
