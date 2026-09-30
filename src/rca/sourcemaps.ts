/**
 * Source-map fallback for frames Sentry did not symbolicate.
 *
 * Sentry normally applies uploaded source maps before sending the webhook, so
 * most frames already point at original sources. When a frame still points at
 * a bundle (e.g. `https://cdn/app.3f9a.js`), fetch the map from the release's
 * files in Sentry and map the position back.
 *
 * Needs SENTRY_AUTH_TOKEN (project:releases scope) and SENTRY_ORG.
 */

import { SourceMapConsumer, type RawSourceMap } from "source-map";
import { config } from "../utils/config.js";
import { logger } from "../utils/logger.js";
import { normalizePath, type Frame } from "./frames.js";

interface ReleaseFile {
  id: string;
  name: string;
}

const MAX_PAGES = 5;

function sentryHeaders(): Record<string, string> {
  return {
    Authorization: `Bearer ${config.SENTRY_AUTH_TOKEN}`,
    "User-Agent": "buglens",
  };
}

function releaseFilesUrl(release: string): URL {
  return new URL(
    `/api/0/organizations/${config.SENTRY_ORG}/releases/${encodeURIComponent(release)}/files/`,
    config.SENTRY_API_BASE_URL
  );
}

function nextCursor(link: string | null): string | null {
  for (const part of (link ?? "").split(",")) {
    if (/rel="next"/.test(part) && /results="true"/.test(part)) {
      return part.match(/cursor="([^"]+)"/)?.[1] ?? null;
    }
  }
  return null;
}

async function findMapFile(
  release: string,
  bundlePath: string
): Promise<ReleaseFile | null> {
  const wanted = `${normalizePath(bundlePath)}.map`;
  let cursor: string | null = null;

  for (let page = 0; page < MAX_PAGES; page++) {
    const url = releaseFilesUrl(release);
    if (cursor) url.searchParams.set("cursor", cursor);
    const res = await fetch(url, { headers: sentryHeaders() });
    if (!res.ok) return null;

    const files = (await res.json()) as ReleaseFile[];
    const match = files.find((f) => {
      const name = normalizePath(f.name);
      return name === wanted || name.endsWith(wanted) || wanted.endsWith(name);
    });
    if (match) return match;

    cursor = nextCursor(res.headers.get("link"));
    if (!cursor) return null;
  }
  return null;
}

const mapCache = new Map<string, RawSourceMap | null>();

async function loadMap(
  release: string,
  bundlePath: string
): Promise<RawSourceMap | null> {
  const key = `${release}\0${bundlePath}`;
  if (mapCache.has(key)) return mapCache.get(key) ?? null;

  let map: RawSourceMap | null = null;
  const file = await findMapFile(release, bundlePath);
  if (file) {
    const url = new URL(`${file.id}/`, releaseFilesUrl(release));
    url.searchParams.set("download", "1");
    const res = await fetch(url, { headers: sentryHeaders() });
    if (res.ok) {
      try {
        map = (await res.json()) as RawSourceMap;
      } catch {
        map = null;
      }
    }
  }
  if (mapCache.size > 200) mapCache.clear();
  mapCache.set(key, map);
  return map;
}

/**
 * Map a bundled frame to its original source position. Returns the
 * original path (as written in the map) and line, or null.
 */
export async function mapFrameWithSentry(
  frame: Frame,
  release: string | null
): Promise<{ path: string; line: number; column: number } | null> {
  if (!config.SENTRY_AUTH_TOKEN || !config.SENTRY_ORG || !release) return null;
  if (frame.line === null) return null;

  try {
    const map = await loadMap(release, frame.rawPath);
    if (!map) return null;
    const consumer = await new SourceMapConsumer(map);
    try {
      const pos = consumer.originalPositionFor({
        line: frame.line,
        column: frame.column ?? 0,
      });
      if (!pos.source || pos.line === null) return null;
      return { path: pos.source, line: pos.line, column: pos.column ?? 0 };
    } finally {
      consumer.destroy();
    }
  } catch (err) {
    logger.warn({ err, release }, "Source map lookup failed");
    return null;
  }
}
