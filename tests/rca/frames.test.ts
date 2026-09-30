import { describe, expect, it } from "vitest";
import {
  crashFrame,
  extractFrames,
  isBundledPath,
  matchRepoPath,
  normalizePath,
} from "../../src/rca/frames.js";
import type { SentryEventPayload } from "../../src/types/sentry.js";

function event(frames: Array<Record<string, unknown>>): SentryEventPayload {
  return {
    event_id: "e1",
    timestamp: 1700000000,
    exception: { values: [{ type: "TypeError", value: "x", stacktrace: { frames } }] },
  } as SentryEventPayload;
}

describe("extractFrames", () => {
  it("returns frames newest-first so the crash frame comes first", () => {
    const frames = extractFrames(
      event([
        { filename: "node_modules/express/router.js", lineno: 10, in_app: false },
        { filename: "src/api/users.ts", lineno: 20, in_app: true },
        { filename: "src/services/user.ts", lineno: 42, in_app: true },
      ])
    );
    expect(frames.map((f) => f.rawPath)).toEqual([
      "src/services/user.ts",
      "src/api/users.ts",
      "node_modules/express/router.js",
    ]);
    expect(crashFrame(frames)?.rawPath).toBe("src/services/user.ts");
  });

  it("uses the last exception in a chained error", () => {
    const e = {
      event_id: "e1",
      timestamp: 1,
      exception: {
        values: [
          { type: "Cause", stacktrace: { frames: [{ filename: "a.ts", lineno: 1 }] } },
          { type: "Wrapper", stacktrace: { frames: [{ filename: "b.ts", lineno: 2 }] } },
        ],
      },
    } as SentryEventPayload;
    expect(extractFrames(e)[0].rawPath).toBe("b.ts");
  });

  it("infers in_app from the path when Sentry omits it", () => {
    const frames = extractFrames(
      event([{ filename: "node_modules/pg/lib/client.js", lineno: 3 }, { filename: "src/db.ts", lineno: 9 }])
    );
    expect(frames.find((f) => f.rawPath === "src/db.ts")?.inApp).toBe(true);
    expect(frames.find((f) => f.rawPath.includes("node_modules"))?.inApp).toBe(false);
  });

  it("skips in-app frames without a line when choosing the crash frame", () => {
    const frames = extractFrames(
      event([
        { filename: "src/a.ts", lineno: 5, in_app: true },
        { filename: "src/b.ts", in_app: true },
      ])
    );
    expect(crashFrame(frames)?.rawPath).toBe("src/a.ts");
  });
});

describe("normalizePath", () => {
  it.each([
    ["webpack:///./src/a.ts", "src/a.ts"],
    ["app:///src/a.ts", "src/a.ts"],
    ["https://cdn.example.com/static/js/main.js?v=1", "static/js/main.js"],
    ["/app/src/a.ts", "app/src/a.ts"],
    ["~/src/a.ts", "src/a.ts"],
  ])("%s -> %s", (input, expected) => {
    expect(normalizePath(input)).toBe(expected);
  });
});

describe("matchRepoPath", () => {
  const files = [
    "src/users/service.ts",
    "src/orders/service.ts",
    "src/index.ts",
    "packages/api/src/index.ts",
    "README.md",
  ];

  it("matches deploy-prefixed absolute paths by suffix", () => {
    expect(matchRepoPath("/var/task/src/users/service.ts", files)).toBe("src/users/service.ts");
    expect(matchRepoPath("webpack:///./src/orders/service.ts", files)).toBe("src/orders/service.ts");
  });

  it("prefers an exact match when the suffix is ambiguous", () => {
    expect(matchRepoPath("src/index.ts", files)).toBe("src/index.ts");
  });

  it("refuses ambiguous bare filenames", () => {
    expect(matchRepoPath("/somewhere/service.ts", files)).toBeNull();
  });

  it("returns null for files not in the repo", () => {
    expect(matchRepoPath("src/missing.ts", files)).toBeNull();
  });
});

describe("isBundledPath", () => {
  it("flags build artifacts", () => {
    expect(isBundledPath("https://cdn.x.com/app.js")).toBe(true);
    expect(isBundledPath("/app/.next/server/chunks/123.js")).toBe(true);
    expect(isBundledPath("dist/main.3f9a2b1c.js")).toBe(true);
    expect(isBundledPath("src/users/service.ts")).toBe(false);
  });
});
