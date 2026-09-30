/**
 * Stack frame handling.
 *
 * Sentry lists frames oldest-first: the frame that threw is the LAST one.
 * Everything here returns frames newest-first (crash frame at index 0).
 */

import type { SentryEventPayload } from "../types/sentry.js";

export interface Frame {
  /** Path or URL as reported by Sentry. */
  rawPath: string;
  line: number | null;
  column: number | null;
  function: string | null;
  inApp: boolean;
  /** Sentry's own source context, when it has it. */
  contextLine?: string;
  /** Path of the matching file in the repo, once resolved. */
  repoPath?: string;
  /** How the frame was resolved to the repo: direct match, or via a source map. */
  resolvedVia?: "path" | "sourcemap";
}

type RawFrame = NonNullable<
  NonNullable<
    NonNullable<SentryEventPayload["exception"]>["values"]
  >[number]["stacktrace"]
>["frames"][number];

/** The exception that was actually thrown (Sentry puts it last in chained errors). */
export function primaryException(event: SentryEventPayload) {
  const values = event.exception?.values ?? [];
  for (let i = values.length - 1; i >= 0; i--) {
    if (values[i].stacktrace?.frames?.length) return values[i];
  }
  return values[values.length - 1];
}

/** Frames newest-first. */
export function extractFrames(event: SentryEventPayload): Frame[] {
  const frames: RawFrame[] = primaryException(event)?.stacktrace?.frames ?? [];
  return frames
    .map(
      (f): Frame => ({
        rawPath: f.abs_path || f.filename || "",
        line: f.lineno ?? null,
        column: f.colno ?? null,
        function: f.function ?? null,
        inApp: f.in_app ?? !isLibraryPath(f.abs_path || f.filename || ""),
        contextLine: f.context_line,
      })
    )
    .filter((f) => f.rawPath !== "")
    .reverse();
}

export function isLibraryPath(p: string): boolean {
  return /(^|\/)node_modules\/|^node:|^internal\/|<anonymous>/.test(p);
}

/**
 * Strip URL schemes and common deploy prefixes so the path can be matched
 * against repo files. `webpack:///./src/a.ts` -> `src/a.ts`.
 */
export function normalizePath(raw: string): string {
  let p = raw.split("?")[0].split("#")[0];
  p = p.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*/, ""); // scheme://host
  p = p.replace(/^\/+/, "");
  p = p.replace(/^(\.\/)+/, "");
  p = p.replace(/^~\//, "");
  p = p.replace(/^_N_E\//i, "");
  return p;
}

/** True when the path is a build artifact that can't exist in the repo as-is. */
export function isBundledPath(raw: string): boolean {
  const p = raw.toLowerCase();
  return (
    /^https?:\/\//.test(p) ||
    /(^|\/)(\.next|_next)\//.test(p) ||
    /\/static\/(js|chunks)\//.test(p) ||
    /\.(min|bundle|chunk)\.js$/.test(p) ||
    /\.[a-f0-9]{8,}\.js$/.test(p)
  );
}

/**
 * Find the repo file a frame path refers to by matching the longest path
 * suffix. `/app/dist/../src/users/service.ts` matches `src/users/service.ts`;
 * ambiguous short matches (e.g. just `index.ts`) are rejected.
 */
export function matchRepoPath(
  rawPath: string,
  repoFiles: readonly string[]
): string | null {
  const parts = normalizePath(rawPath).split("/").filter(Boolean);
  if (parts.length === 0) return null;

  for (let start = 0; start < parts.length; start++) {
    const suffix = parts.slice(start).join("/");
    const matches = repoFiles.filter(
      (f) => f === suffix || f.endsWith(`/${suffix}`)
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      const exact = matches.find((m) => m === suffix);
      if (exact) return exact;
      // Ambiguous: only accept if the suffix is specific (dir + file).
      return null;
    }
  }
  return null;
}

/** First (newest) in-app frame that has a line number. */
export function crashFrame(frames: readonly Frame[]): Frame | null {
  return (
    frames.find((f) => f.inApp && f.line !== null) ??
    frames.find((f) => f.line !== null) ??
    null
  );
}
