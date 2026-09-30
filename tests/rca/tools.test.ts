import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  runTool,
  SeenIndex,
  ToolError,
  validateSubmission,
} from "../../src/rca/tools.js";
import { createFixtureRepo, lines, type FixtureRepo } from "./git-fixture.js";

let fx: FixtureRepo;
let first: string;
let deployed: string;
let unrelated: string;

beforeAll(() => {
  fx = createFixtureRepo();
  first = fx.commit("initial", { "src/a.ts": lines(50, { 10: "const token = getToken();" }) });
  deployed = fx.commit("use token", { "src/a.ts": lines(50, { 10: "const token = getToken();", 20: "send(token.value);" }) });
  // A commit on another branch: exists in the repo but not in the deployed code.
  const git = (args: string[]) => execFileSync("git", args, { cwd: fx.dir, encoding: "utf8" });
  git(["checkout", "-q", "-b", "other", first]);
  unrelated = fx.commit("side branch", { "src/b.ts": "x" });
  git(["checkout", "-q", "main"]);
});

afterAll(() => fx.cleanup());

describe("runTool", () => {
  it("read_file returns numbered lines and records them as seen", async () => {
    const seen = new SeenIndex();
    const out = await runTool(fx.repo, deployed, seen, "read_file", {
      path: "src/a.ts",
      start_line: 18,
      end_line: 22,
    });
    expect(out).toContain("20 | send(token.value);");
    expect(out).toContain("lines 18-22 of 50");
    expect(seen.hasLine("src/a.ts", 20)).toBe(true);
    expect(seen.hasLine("src/a.ts", 40)).toBe(false);
  });

  it("read_file reads the deployed commit, not the working tree", async () => {
    const out = await runTool(fx.repo, first, new SeenIndex(), "read_file", {
      path: "src/a.ts",
      start_line: 20,
      end_line: 20,
    });
    expect(out).not.toContain("send(token.value)");
  });

  it("grep finds matches and marks those lines seen", async () => {
    const seen = new SeenIndex();
    const out = await runTool(fx.repo, deployed, seen, "grep", { pattern: "token\\.value" });
    expect(out).toBe("src/a.ts:20:send(token.value);");
    expect(seen.hasLine("src/a.ts", 20)).toBe(true);
    expect(await runTool(fx.repo, deployed, seen, "grep", { pattern: "nothing-here" })).toBe(
      "No matches."
    );
  });

  it("git_blame attributes lines and records commits as seen", async () => {
    const seen = new SeenIndex();
    const out = await runTool(fx.repo, deployed, seen, "git_blame", {
      path: "src/a.ts",
      start_line: 20,
      end_line: 20,
    });
    expect(out).toContain(deployed.slice(0, 7));
    expect(out).toContain("use token");
    expect(seen.hasCommit(deployed)).toBe(true);
  });

  it("show_commit shows the diff and records the commit", async () => {
    const seen = new SeenIndex();
    const out = await runTool(fx.repo, deployed, seen, "show_commit", { sha: deployed.slice(0, 10) });
    expect(out).toContain("+send(token.value);");
    expect(seen.hasCommit(deployed)).toBe(true);
  });

  it("rejects unsafe paths and bad input as ToolErrors", async () => {
    const seen = new SeenIndex();
    await expect(
      runTool(fx.repo, deployed, seen, "read_file", { path: "../etc/passwd", start_line: 1, end_line: 2 })
    ).rejects.toBeInstanceOf(ToolError);
    await expect(
      runTool(fx.repo, deployed, seen, "read_file", { path: "--output=x", start_line: 1, end_line: 2 })
    ).rejects.toBeInstanceOf(ToolError);
    await expect(
      runTool(fx.repo, deployed, seen, "show_commit", { sha: "HEAD; rm -rf /" })
    ).rejects.toBeInstanceOf(ToolError);
    await expect(runTool(fx.repo, deployed, seen, "nope", {})).rejects.toBeInstanceOf(ToolError);
  });
});

describe("validateSubmission", () => {
  const base = {
    root_cause: "token can be null when the session expired",
    fix: "Guard token before use",
    confidence: 0.8,
  };

  it("accepts evidence and a suspect the agent has seen", async () => {
    const seen = new SeenIndex();
    seen.addRange("src/a.ts", 15, 25);
    seen.addCommit(deployed);
    const { submission, problems } = await validateSubmission(fx.repo, deployed, seen, {
      ...base,
      suspect_commit_sha: deployed.slice(0, 8),
      evidence: [{ file: "src/a.ts", line: 20, why: "dereferences token" }],
    });
    expect(problems).toEqual([]);
    expect(submission?.suspect_commit_sha).toBe(deployed);
  });

  it("rejects evidence the agent never saw", async () => {
    const seen = new SeenIndex();
    seen.addRange("src/a.ts", 15, 25);
    const { submission, problems } = await validateSubmission(fx.repo, deployed, seen, {
      ...base,
      suspect_commit_sha: null,
      evidence: [{ file: "src/a.ts", line: 45, why: "made up" }],
    });
    expect(submission).toBeNull();
    expect(problems[0]).toContain("src/a.ts:45");
  });

  it("rejects a suspect commit that is not in the deployed code", async () => {
    const seen = new SeenIndex();
    seen.addCommit(unrelated);
    const { problems } = await validateSubmission(fx.repo, deployed, seen, {
      ...base,
      suspect_commit_sha: unrelated,
      evidence: [],
    });
    expect(problems[0]).toContain("not part of the deployed code");
  });

  it("rejects a suspect commit that was never shown", async () => {
    const { problems } = await validateSubmission(fx.repo, deployed, new SeenIndex(), {
      ...base,
      suspect_commit_sha: first,
      evidence: [],
    });
    expect(problems[0]).toContain("never shown");
  });

  it("accepts null suspect and rejects out-of-range confidence", async () => {
    const ok = await validateSubmission(fx.repo, deployed, new SeenIndex(), {
      ...base,
      suspect_commit_sha: null,
      evidence: [],
    });
    expect(ok.submission?.suspect_commit_sha).toBeNull();

    const bad = await validateSubmission(fx.repo, deployed, new SeenIndex(), {
      ...base,
      confidence: 3,
      suspect_commit_sha: null,
      evidence: [],
    });
    expect(bad.problems).toContain("confidence must be 0..1");
  });
});
