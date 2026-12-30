import path from "node:path";
import { execFileSync } from "node:child_process";
import { LuaLSError } from "../errors.js";
import { logger } from "../logger.js";
import { getBaseLuaLSCacheDir, getCacheDir, listCachedLuaLSVersions } from "./cache.js";
import { getPlatformInfo } from "./platform.js";
import { assertValidLuaLSBinary, rethrowLuaLSPermissionError } from "./validation.js";
import {
  DEFAULT_LUALS_VERSION,
  compareLuaLSVersions,
  parseLuaLSMajor,
  parseLuaLSMajorSelector,
  sanitizeLuaLSVersion,
  warnIfUnsupportedLuaLSVersion,
} from "./version.js";

/** Normalizes an offline LuaLS version selector or tag into its canonical form. */
function normalizeOfflineRequest(version: string): {
  requested: string | null;
  majorSelector: number | null;
} {
  const effectiveVersion = version.trim() || DEFAULT_LUALS_VERSION;
  const majorSelector = parseLuaLSMajorSelector(effectiveVersion);
  const requested =
    effectiveVersion === "latest"
      ? "latest"
      : majorSelector !== null
        ? `${majorSelector}.x`
        : sanitizeLuaLSVersion(effectiveVersion);
  return { requested, majorSelector };
}

/** Validates an explicit local executable and checks a requested version against its output. */
export function validateOfflineBinary(binary: string, version: string): string {
  const resolved = assertValidLuaLSBinary(binary, "offline local binary");
  const { requested: normalized, majorSelector } = normalizeOfflineRequest(version);
  const requested = normalized ?? version.trim();
  const output = execFileSync(resolved, ["--version"], { encoding: "utf-8", timeout: 5000 });
  const parts = output
    .split(/\s+/)
    .map((part) => sanitizeLuaLSVersion(part))
    .filter((part): part is string => part !== null);
  const detected = parts.find((part) => parseLuaLSMajor(part) !== null) ?? null;

  if (requested !== "latest") {
    const matches =
      majorSelector !== null
        ? detected !== null && parseLuaLSMajor(detected) === majorSelector
        : parts.includes(requested);
    if (!matches) {
      throw new LuaLSError(
        `Offline LuaLS binary ${resolved} does not match requested version ${requested}.`,
        "ERR_LUALS_OFFLINE",
        `Run 'nanos-lint warmup${requested === DEFAULT_LUALS_VERSION ? "" : ` --luals-version ${requested}`}' online or set LUALS_BIN to a matching binary.`,
      );
    }
  }

  warnIfUnsupportedLuaLSVersion(detected ?? requested);
  return resolved;
}

/** Resolves local LuaLS assets without changing cache entries or discovering remote releases. */
export function resolveOfflineLuaLS(version: string, cacheDir = getBaseLuaLSCacheDir()): string {
  const { requested, majorSelector } = normalizeOfflineRequest(version);
  if (!requested) {
    throw new LuaLSError(`Invalid LuaLS version: "${version}".`, "ERR_LUALS_INVALID_VERSION");
  }
  if (process.env.LUALS_BIN) {
    return validateOfflineBinary(process.env.LUALS_BIN, requested);
  }
  const versions = listCachedLuaLSVersions(cacheDir).sort((a, b) => compareLuaLSVersions(b, a));
  const selected =
    requested === "latest"
      ? versions[0]
      : majorSelector !== null
        ? versions.find((v) => parseLuaLSMajor(v) === majorSelector)
        : versions.find((v) => v === requested);
  if (selected) {
    warnIfUnsupportedLuaLSVersion(selected);
    logger.info(`[luals] Offline: using cached LuaLS ${selected}.`);
    return path.join(getCacheDir(selected, cacheDir), getPlatformInfo(selected).binaryRelativePath);
  }
  try {
    const output = execFileSync(
      process.platform === "win32" ? "where.exe" : "which",
      ["lua-language-server"],
      { encoding: "utf-8" },
    );
    const found = output.trim().split(/\r?\n/)[0];
    if (found) return validateOfflineBinary(found, requested);
  } catch (err) {
    if (err instanceof LuaLSError && err.code === "ERR_LUALS_OFFLINE") {
      throw err;
    }
    rethrowLuaLSPermissionError(err, "lua-language-server", "execute");
  }
  throw new LuaLSError(
    `Offline: no usable local LuaLS binary for ${requested}.`,
    "ERR_LUALS_OFFLINE",
    `Run 'nanos-lint warmup${requested === DEFAULT_LUALS_VERSION ? "" : ` --luals-version ${requested}`}' online or set LUALS_BIN to a matching local executable.`,
  );
}
