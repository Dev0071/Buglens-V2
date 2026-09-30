import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findSuspects, parseBlamePorcelain, parseLog } from "../../src/rca/suspects.js";
import { createFixtureRepo, lines, type FixtureRepo } from "./git-fixture.js";

const DAY = 86_400_000;
const errorTime = new Date("2026-09-20T12:00:00Z");
const daysBefore = (n: number) => new Date(errorTime.getTime() - n * DAY).toISOString();

/**
 * History (oldest first):
 *   base      30 days before  — service.ts and api/users.ts
 *   bug       5 days before   — changes service.ts:42 (the crashing line)
 *   docs      4 days before   — README only
 *   caller    3 days before   — changes api/users.ts:20 (the calling frame)
 *   shift     2 days before   — inserts 3 lines at the top of service.ts
 *
 * The deployed code crashes at service.ts:45 (42 + 3 shifted lines).
 */
let fx: FixtureRepo;
const sha: Record<string, string> = {};

beforeAll(() => {
  fx = createFixtureRepo();
  sha.base = fx.commit(
    "initial",
    { "src/users/service.ts": lines(60), "src/api/users.ts": lines(30), "README.md": "hi" },
    { date: daysBefore(30) }
  );
  sha.bug = fx.commit(
    "Use cache in getUser",
    { "src/users/service.ts": lines(60, { 42: "  return cache.get(id).name;" }) },
    { date: daysBefore(5), author: "Ada <ada@example.com>" }
  );
  sha.docs = fx.commit("Docs", { "README.md": "hello" }, { date: daysBefore(4) });
  sha.caller = fx.commit(
    "Tweak handler",
    { "src/api/users.ts": lines(30, { 20: "  const user = getUser(req.params.id);" }) },
    { date: daysBefore(3) }
  );
  sha.shift = fx.commit(
    "Add imports",
    {
      "src/users/service.ts":
        "import a from 'a';\nimport b from 'b';\nimport c from 'c';\n" +
        lines(60, { 42: "  return cache.get(id).name;" }),
    },
    { date: daysBefore(2) }
  );
});

afterAll(() => fx.cleanup());

const stack = [
  { path: "src/users/service.ts", line: 45 },
  { path: "src/api/users.ts", line: 20 },
];

describe("findSuspects", () => {
  it("ranks the commit that last changed the crashing line first (deploy range)", async () => {
    const result = await findSuspects(fx.repo, {
      deployedSha: sha.shift,
      prevSha: sha.base,
      errorTime,
      stack,
    });

    expect(result.mode).toBe("deploy_range");
    expect(result.candidates).toBe(3); // docs commit doesn't touch the stack
    expect(result.suspects.map((s) => s.sha)).toEqual([sha.bug, sha.caller, sha.shift]);
    expect(result.suspects[0].reasons[0]).toContain("last changed the crashing line");
    expect(result.suspects[0].author).toBe("Ada");
    expect(result.suspects[0].diff).toContain("+  return cache.get(id).name;");
  });

  it("falls back to a time window without deploy history", async () => {
    const result = await findSuspects(fx.repo, {
      deployedSha: sha.shift,
      prevSha: null,
      errorTime,
      stack,
    });
    expect(result.mode).toBe("time_window");
    expect(result.suspects[0].sha).toBe(sha.bug);
    // The 30-day-old base commit is outside the window.
    expect(result.suspects.map((s) => s.sha)).not.toContain(sha.base);
  });

  it("ignores a previous deploy that is not an ancestor", async () => {
    const result = await findSuspects(fx.repo, {
      deployedSha: sha.bug,
      prevSha: sha.shift, // newer than deployed: not an ancestor
      errorTime,
      stack: [{ path: "src/users/service.ts", line: 42 }],
    });
    expect(result.mode).toBe("time_window");
  });

  it("returns no suspects when nothing in range touched the stack", async () => {
    const result = await findSuspects(fx.repo, {
      deployedSha: sha.docs,
      prevSha: sha.bug,
      errorTime,
      stack: [{ path: "src/users/service.ts", line: 42 }],
    });
    expect(result.suspects).toEqual([]);
  });
});

describe("parsers", () => {
  it("parses blame porcelain into final line numbers per commit", () => {
    const a = "a".repeat(40);
    const b = "b".repeat(40);
    const out = `${a} 1 10 2\nauthor X\n\tcode\n${a} 2 11\n\tcode\n${b} 5 12 1\n\tcode\n`;
    const parsed = parseBlamePorcelain(out);
    expect(parsed.get(a)).toEqual([10, 11]);
    expect(parsed.get(b)).toEqual([12]);
  });

  it("parses log records with files", () => {
    const out = "\x1eabc\x1fAda\x1f2026-01-01T00:00:00Z\x1fFix it\n\nsrc/a.ts\nsrc/b.ts\n";
    expect(parseLog(out)).toEqual([
      {
        sha: "abc",
        author: "Ada",
        date: "2026-01-01T00:00:00Z",
        subject: "Fix it",
        files: ["src/a.ts", "src/b.ts"],
      },
    ]);
  });
});
