/**
 * Tools the investigation agent can call. Every tool reads the repo at the
 * deployed commit and records which file lines it has shown the model, so a
 * final answer can only cite code the agent actually looked at.
 */

import type Anthropic from "@anthropic-ai/sdk";
import { isSafeRepoPath, isValidRev, type Repo } from "./repo.js";
import { commitDiff, parseLog } from "./suspects.js";

const MAX_READ_LINES = 200;
const MAX_GREP_HITS = 50;
const MAX_LOG_ENTRIES = 30;
const MAX_TOOL_OUTPUT_CHARS = 12_000;

export interface Evidence {
  file: string;
  line: number;
  why: string;
}

export interface RcaSubmission {
  root_cause: string;
  suspect_commit_sha: string | null;
  fix: string;
  confidence: number;
  evidence: Evidence[];
}

/**
 * What the model has seen so far: file line ranges and commit SHAs.
 */
export class SeenIndex {
  private ranges = new Map<string, Array<[number, number]>>();
  readonly commits = new Set<string>();

  addRange(file: string, start: number, end: number): void {
    const list = this.ranges.get(file) ?? [];
    list.push([start, end]);
    this.ranges.set(file, list);
  }

  addCommit(sha: string): void {
    this.commits.add(sha.toLowerCase());
  }

  hasLine(file: string, line: number, tolerance = 3): boolean {
    return (this.ranges.get(file) ?? []).some(
      ([s, e]) => line >= s - tolerance && line <= e + tolerance
    );
  }

  hasCommit(sha: string): boolean {
    const s = sha.toLowerCase();
    for (const c of this.commits) {
      if (c.startsWith(s) || s.startsWith(c)) return true;
    }
    return false;
  }
}

export const SUBMIT_TOOL = "submit_rca";

export const TOOL_DEFINITIONS: Anthropic.Beta.BetaTool[] = [
  {
    name: "read_file",
    description:
      "Read lines from a file at the deployed commit. Returns numbered lines. Max 200 lines per call.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repo-relative path" },
        start_line: { type: "integer", minimum: 1 },
        end_line: { type: "integer", minimum: 1 },
      },
      required: ["path", "start_line", "end_line"],
      additionalProperties: false,
    },
  },
  {
    name: "grep",
    description:
      "Search the repo at the deployed commit with a regular expression (git grep -E). Returns up to 50 file:line:text hits.",
    input_schema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path_glob: {
          type: "string",
          description: "Optional pathspec to limit the search, e.g. 'src/**/*.ts'",
        },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    name: "git_blame",
    description:
      "Show which commit last changed each line in a range, at the deployed commit.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        start_line: { type: "integer", minimum: 1 },
        end_line: { type: "integer", minimum: 1 },
      },
      required: ["path", "start_line", "end_line"],
      additionalProperties: false,
    },
  },
  {
    name: "git_log",
    description:
      "List recent commits reachable from the deployed commit, optionally limited to a path.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        max_count: { type: "integer", minimum: 1, maximum: MAX_LOG_ENTRIES },
      },
      additionalProperties: false,
    },
  },
  {
    name: "show_commit",
    description:
      "Show a commit's message and diff, optionally limited to one file. Diff is truncated.",
    input_schema: {
      type: "object",
      properties: {
        sha: { type: "string" },
        path: { type: "string" },
      },
      required: ["sha"],
      additionalProperties: false,
    },
  },
  {
    name: SUBMIT_TOOL,
    description:
      "Submit the final root-cause analysis. Call exactly once, when you are done investigating.",
    input_schema: {
      type: "object",
      properties: {
        root_cause: {
          type: "string",
          description:
            "2-4 sentences: what failed, why, and under which condition.",
        },
        suspect_commit_sha: {
          type: ["string", "null"],
          description:
            "SHA of the commit that introduced the bug, or null if the evidence does not point to one.",
        },
        fix: {
          type: "string",
          description: "Concrete fix: what to change, where.",
        },
        confidence: {
          type: "number",
          minimum: 0,
          maximum: 1,
          description:
            "How sure you are that root_cause is correct, from the evidence.",
        },
        evidence: {
          type: "array",
          description:
            "Code lines supporting the root cause. Each must be a line you have seen in this investigation.",
          items: {
            type: "object",
            properties: {
              file: { type: "string" },
              line: { type: "integer" },
              why: { type: "string" },
            },
            required: ["file", "line", "why"],
            additionalProperties: false,
          },
        },
      },
      required: ["root_cause", "suspect_commit_sha", "fix", "confidence", "evidence"],
      additionalProperties: false,
    },
  },
];

export function numberLines(content: string, start: number, end: number): string {
  const lines = content.split("\n");
  const from = Math.max(1, start);
  const to = Math.min(lines.length, end);
  const width = String(to).length;
  const out: string[] = [];
  for (let n = from; n <= to; n++) {
    out.push(`${String(n).padStart(width)} | ${lines[n - 1]}`);
  }
  return out.join("\n");
}

function truncate(text: string): string {
  return text.length > MAX_TOOL_OUTPUT_CHARS
    ? `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n… (output truncated)`
    : text;
}

function str(input: Record<string, unknown>, key: string): string | undefined {
  const v = input[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

function int(input: Record<string, unknown>, key: string): number | undefined {
  const v = input[key];
  return typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : undefined;
}

export class ToolError extends Error {}

function requirePath(input: Record<string, unknown>, key = "path"): string {
  const p = str(input, key);
  if (!p || !isSafeRepoPath(p)) {
    throw new ToolError(`"${key}" must be a repo-relative path`);
  }
  return p;
}

/**
 * Execute one (non-submit) tool call against the repo at `sha`.
 */
export async function runTool(
  repo: Repo,
  sha: string,
  seen: SeenIndex,
  name: string,
  input: Record<string, unknown>
): Promise<string> {
  switch (name) {
    case "read_file": {
      const path = requirePath(input);
      const start = int(input, "start_line") ?? 1;
      const end = Math.min(int(input, "end_line") ?? start + 80, start + MAX_READ_LINES - 1);
      const content = await repo.readFile(sha, path).catch(() => {
        throw new ToolError(`File not found at deployed commit: ${path}`);
      });
      const total = content.split("\n").length;
      if (start > total) {
        throw new ToolError(`${path} has only ${total} lines`);
      }
      seen.addRange(path, start, Math.min(end, total));
      return `${path} (lines ${start}-${Math.min(end, total)} of ${total})\n${numberLines(content, start, end)}`;
    }

    case "grep": {
      const pattern = str(input, "pattern");
      if (!pattern) throw new ToolError(`"pattern" is required`);
      const glob = str(input, "path_glob");
      if (glob && !isSafeRepoPath(glob)) throw new ToolError(`Invalid path_glob`);
      const args = ["grep", "-n", "-I", "-E", "-e", pattern, sha];
      if (glob) args.push("--", glob);
      const out = await repo.git(args, { noMatchOk: true }).catch((err: Error) => {
        throw new ToolError(`grep failed: ${err.message}`);
      });
      const hits = out
        .split("\n")
        .filter(Boolean)
        .map((l) => l.slice(sha.length + 1)); // strip "<sha>:"
      for (const hit of hits.slice(0, MAX_GREP_HITS)) {
        const m = hit.match(/^(.+?):(\d+):/);
        if (m) seen.addRange(m[1], Number(m[2]), Number(m[2]));
      }
      if (hits.length === 0) return "No matches.";
      const shown = hits.slice(0, MAX_GREP_HITS).join("\n");
      return hits.length > MAX_GREP_HITS
        ? `${shown}\n… (${hits.length - MAX_GREP_HITS} more matches)`
        : shown;
    }

    case "git_blame": {
      const path = requirePath(input);
      const start = int(input, "start_line") ?? 1;
      const end = Math.min(int(input, "end_line") ?? start + 20, start + MAX_READ_LINES - 1);
      const out = await repo
        .git(["blame", "-s", "--date=short", "-L", `${start},${end}`, sha, "--", path])
        .catch(() => {
          throw new ToolError(`Could not blame ${path}:${start}-${end}`);
        });
      const shaRe = /^\^?([0-9a-f]{7,40})/;
      for (const line of out.split("\n")) {
        const m = line.match(shaRe);
        if (m) seen.addCommit(m[1]);
      }
      seen.addRange(path, start, end);
      // Add author/date per commit so the model can judge recency.
      const shas = [...new Set(out.split("\n").map((l) => l.match(shaRe)?.[1]).filter(Boolean))] as string[];
      const meta = shas.length
        ? await repo.git(["show", "-s", "--format=%h %an %ad %s", "--date=short", ...shas])
        : "";
      return `${out}\nCommits:\n${meta}`;
    }

    case "git_log": {
      const path = str(input, "path");
      if (path && !isSafeRepoPath(path)) throw new ToolError(`Invalid path`);
      const max = Math.min(int(input, "max_count") ?? 15, MAX_LOG_ENTRIES);
      const args = [
        "log",
        "--format=%x1e%H%x1f%an%x1f%aI%x1f%s",
        "--name-only",
        `--max-count=${max}`,
        sha,
      ];
      if (path) args.push("--", path);
      const commits = parseLog(await repo.git(args));
      commits.forEach((c) => seen.addCommit(c.sha));
      if (commits.length === 0) return "No commits.";
      return commits
        .map(
          (c) =>
            `${c.sha.slice(0, 12)} ${c.date.slice(0, 10)} ${c.author}: ${c.subject}\n  files: ${c.files.slice(0, 8).join(", ")}${c.files.length > 8 ? ", …" : ""}`
        )
        .join("\n");
    }

    case "show_commit": {
      const rev = str(input, "sha");
      if (!rev || !isValidRev(rev)) throw new ToolError(`"sha" must be a commit SHA`);
      const full = await repo.resolveRev(rev);
      if (!full) throw new ToolError(`Unknown commit ${rev}`);
      const path = str(input, "path");
      if (path && !isSafeRepoPath(path)) throw new ToolError(`Invalid path`);
      seen.addCommit(full);
      const header = await repo.git([
        "show",
        "-s",
        "--format=commit %H%nAuthor: %an%nDate:   %aI%n%n%B",
        full,
      ]);
      const stat = await repo.git(["show", "--format=", "--stat", full]);
      const diff = await commitDiff(repo, full, path, 300);
      return `${header.trim()}\n\n${stat.trim()}\n\n${diff}`;
    }

    default:
      throw new ToolError(`Unknown tool ${name}`);
  }
}

export function formatToolOutput(text: string): string {
  return truncate(text);
}

/**
 * Check a submission against what the agent has seen. Returns a list of
 * problems (empty when valid).
 */
export async function validateSubmission(
  repo: Repo,
  deployedSha: string,
  seen: SeenIndex,
  input: Record<string, unknown>
): Promise<{ submission: RcaSubmission | null; problems: string[] }> {
  const problems: string[] = [];
  const rootCause = str(input, "root_cause");
  const fix = str(input, "fix");
  const confidence = typeof input.confidence === "number" ? input.confidence : NaN;
  if (!rootCause) problems.push("root_cause is empty");
  if (!fix) problems.push("fix is empty");
  if (!(confidence >= 0 && confidence <= 1)) problems.push("confidence must be 0..1");

  let suspect: string | null = null;
  if (typeof input.suspect_commit_sha === "string" && input.suspect_commit_sha.trim()) {
    const rev = input.suspect_commit_sha.trim();
    const full = isValidRev(rev) ? await repo.resolveRev(rev) : null;
    if (!full) {
      problems.push(`suspect_commit_sha ${rev} is not a commit in this repo`);
    } else if (!(await repo.isAncestor(full, deployedSha))) {
      problems.push(`suspect commit ${rev} is not part of the deployed code`);
    } else if (!seen.hasCommit(full)) {
      problems.push(`suspect commit ${rev} was never shown in this investigation`);
    } else {
      suspect = full;
    }
  }

  const evidence: Evidence[] = [];
  const rawEvidence = Array.isArray(input.evidence) ? input.evidence : [];
  for (const item of rawEvidence) {
    const e = item as Record<string, unknown>;
    const file = str(e, "file");
    const line = int(e, "line");
    const why = str(e, "why") ?? "";
    if (!file || !line) continue;
    if (!seen.hasLine(file, line)) {
      problems.push(`evidence ${file}:${line} was not shown in this investigation`);
      continue;
    }
    evidence.push({ file, line, why });
  }

  if (problems.length > 0) return { submission: null, problems };
  return {
    submission: {
      root_cause: rootCause!,
      suspect_commit_sha: suspect,
      fix: fix!,
      confidence,
      evidence,
    },
    problems,
  };
}
