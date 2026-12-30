import { logger } from "../logger.js";
import { LuaLSError } from "../errors.js";
import { guardedFetch } from "../download-guard.js";

export const SUPPORTED_LUALS_MAJOR = 3;
export const FALLBACK_LUALS_VERSION = "3.19.4";
export const DEFAULT_LUALS_VERSION = `${SUPPORTED_LUALS_MAJOR}.x`;

/** Characters accepted in a safe LuaLS version tag. */
const SAFE_VERSION_CHARS: ReadonlyMap<string, string> = new Map(
  [..."0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz._-"].map((ch) => [ch, ch]),
);

const MAX_VERSION_LENGTH = 64;

/** Parses the major version number from a LuaLS release tag, or null if non-numeric. */
export function parseLuaLSMajor(version: string): number | null {
  const sanitized = sanitizeLuaLSVersion(version);
  if (!sanitized) return null;
  const match = /^(\d+)(?:\.|$|-)/.exec(sanitized);
  return match?.[1] ? Number.parseInt(match[1], 10) : null;
}

/** Parses a major-version track selector such as "3.x" or "4.x". */
export function parseLuaLSMajorSelector(raw: string): number | null {
  const match = /^([1-9]\d*)\.x$/i.exec(raw.trim());
  return match?.[1] ? Number.parseInt(match[1], 10) : null;
}

/** Compares two LuaLS release tags numerically by major.minor.patch, returning > 0 when a > b. */
export function compareLuaLSVersions(a: string, b: string): number {
  const normalize = (v: string): string => sanitizeLuaLSVersion(v) ?? v.trim().replace(/^v/, "");
  const parseParts = (
    v: string,
  ): { major: number; minor: number; patch: number; prerelease: string | null } | null => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(v);
    if (!match?.[1] || !match[2] || !match[3]) return null;
    return {
      major: Number.parseInt(match[1], 10),
      minor: Number.parseInt(match[2], 10),
      patch: Number.parseInt(match[3], 10),
      prerelease: match[4] ?? null,
    };
  };
  const na = normalize(a);
  const nb = normalize(b);
  const pa = parseParts(na);
  const pb = parseParts(nb);
  if (pa && pb) {
    if (pa.major !== pb.major) return pa.major - pb.major;
    if (pa.minor !== pb.minor) return pa.minor - pb.minor;
    if (pa.patch !== pb.patch) return pa.patch - pb.patch;
    if (pa.prerelease === pb.prerelease) return 0;
    if (pa.prerelease === null) return 1;
    if (pb.prerelease === null) return -1;
    return pa.prerelease.localeCompare(pb.prerelease, "en", { numeric: true });
  }
  return na.localeCompare(nb, "en", { numeric: true });
}

/** Logs a warning when the resolved LuaLS version is outside the supported major track. */
export function warnIfUnsupportedLuaLSVersion(version: string): void {
  const major = parseLuaLSMajor(version);
  if (major !== null && major !== SUPPORTED_LUALS_MAJOR) {
    logger.warn(
      `[luals] LuaLS ${version} is outside the supported ${SUPPORTED_LUALS_MAJOR}.x series and may be incompatible with nanos-lint.`,
    );
  }
}

/** Validates and normalizes a LuaLS version string to prevent path traversal or injection. */
export function sanitizeLuaLSVersion(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_VERSION_LENGTH) {
    return null;
  }

  let version = "";
  for (const ch of trimmed) {
    const allowed = SAFE_VERSION_CHARS.get(ch);
    if (allowed === undefined) {
      return null;
    }
    version += allowed;
  }

  if (version.charCodeAt(0) === 0x76 /* "v" */) {
    version = version.slice(1);
  }

  const first = version.charCodeAt(0);
  const startsAlphanumeric =
    (first >= 0x30 && first <= 0x39) || // 0-9
    (first >= 0x41 && first <= 0x5a) || // A-Z
    (first >= 0x61 && first <= 0x7a); // a-z

  return startsAlphanumeric ? version : null;
}

interface GitHubReleaseEntry {
  tag_name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
}

/** Selects the highest non-draft, non-prerelease tag matching a major version. */
function pickLatestTagForMajor(releases: unknown, major: number): string | null {
  if (!Array.isArray(releases)) return null;
  const matching: string[] = [];
  for (const entry of releases as GitHubReleaseEntry[]) {
    if (entry?.draft === true || entry?.prerelease === true) continue;
    if (typeof entry?.tag_name !== "string") continue;
    const version = sanitizeLuaLSVersion(entry.tag_name);
    if (version && parseLuaLSMajor(version) === major) {
      matching.push(version);
    }
  }
  matching.sort((a, b) => compareLuaLSVersions(b, a));
  return matching[0] ?? null;
}

/**
 * Fetches the latest available LuaLS release tag from the GitHub API.
 * When `major` is provided, only stable releases in that major line are considered.
 */
export async function fetchLatestLuaLSVersionFromGitHub(major?: number): Promise<string | null> {
  const apiUrl =
    major === undefined
      ? "https://api.github.com/repos/LuaLS/lua-language-server/releases/latest"
      : "https://api.github.com/repos/LuaLS/lua-language-server/releases?per_page=100";
  try {
    const headers: Record<string, string> = { "User-Agent": "nanos-lint" };
    if (process.env.GITHUB_TOKEN) {
      headers["Authorization"] = `token ${process.env.GITHUB_TOKEN}`;
    }
    const result = await guardedFetch(apiUrl, {
      headers,
      signal: AbortSignal.timeout(5000),
    });
    if (!result.ok || !result.response) {
      if (result.reason && result.reason !== "network-error") {
        logger.warn(
          `[luals] Refused LuaLS release lookup: requests must stay on allowlisted GitHub infrastructure over HTTPS (${result.url ?? "unknown URL"}).`,
        );
      }
      return null;
    }
    const res = result.response;
    if (res.ok) {
      const data: unknown = await res.json();
      if (major !== undefined) {
        return pickLatestTagForMajor(data, major);
      }
      const tagName = (data as { tag_name?: unknown })?.tag_name;
      return typeof tagName === "string" ? sanitizeLuaLSVersion(tagName) : null;
    }
  } catch (err) {
    logger.debug(
      `[luals] Failed to resolve latest LuaLS version from GitHub API: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return null;
}

/**
 * Resolves the latest LuaLS release tag from GitHub (optionally scoped to a major track),
 * falling back to FALLBACK_LUALS_VERSION if offline or unreachable.
 */
export async function resolveLatestLuaLSVersion(major?: number): Promise<string> {
  const version = await fetchLatestLuaLSVersionFromGitHub(major);
  return version || FALLBACK_LUALS_VERSION;
}

/**
 * Resolves a version string (default "3.x", "latest", "<major>.x", or an exact tag).
 *
 * @throws when an explicitly requested version is not a valid tag or cannot be resolved.
 */
export async function resolveLuaLSVersion(version?: string): Promise<string> {
  const normalized = version?.trim();
  if (!normalized || normalized.toLowerCase() === DEFAULT_LUALS_VERSION) {
    return await resolveLatestLuaLSVersion(SUPPORTED_LUALS_MAJOR);
  }
  if (normalized === "latest") {
    return await resolveLatestLuaLSVersion();
  }
  const majorSelector = parseLuaLSMajorSelector(normalized);
  if (majorSelector !== null) {
    if (majorSelector === SUPPORTED_LUALS_MAJOR) {
      return await resolveLatestLuaLSVersion(majorSelector);
    }
    const tag = await fetchLatestLuaLSVersionFromGitHub(majorSelector);
    if (!tag) {
      throw new LuaLSError(
        `Could not resolve a LuaLS release for unsupported track "${normalized}".`,
        "ERR_LUALS_INVALID_VERSION",
        `Provide an exact release tag (e.g. "${majorSelector}.0.0") or use "${DEFAULT_LUALS_VERSION}".`,
      );
    }
    return tag;
  }
  const sanitized = sanitizeLuaLSVersion(normalized);
  if (!sanitized) {
    throw new LuaLSError(
      `Invalid LuaLS version: "${version}". Expected a release tag such as "3.19.4", "${DEFAULT_LUALS_VERSION}", or "latest".`,
      "ERR_LUALS_INVALID_VERSION",
      `Provide a valid release tag like '3.19.4', '${DEFAULT_LUALS_VERSION}', or 'latest'.`,
    );
  }
  return sanitized;
}
