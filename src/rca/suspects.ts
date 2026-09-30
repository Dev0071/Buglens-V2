/**
 * Suspect-commit ranking: which change most likely introduced this error?
 *
 * Candidates are the commits that shipped in this deploy (prev..deployed),
 * or — without deploy history — commits in the two weeks before the error.
 * They are ranked by `git blame` of the lines around each stack frame at the
 * deployed commit: a commit that last touched the crashing lines is the
 * strongest signal. Blame runs on the deployed code, so later commits that
 * shift line numbers don't break the match.
 */

import type { Repo } from "./repo.js";

export interface StackLocation {
  path: string;
  line: number;
}

export interface CommitInfo {
  sha: string;
  author: string;
  date: string;
  subject: string;
  files: string[];
}

export interface Suspect extends CommitInfo {
  score: number;
  reasons: string[];
  /** Diff of the most relevant file, truncated. */
  diff: string;
}

export interface SuspectSearch {
  mode: "deploy_range" | "time_window";
  range: string;
  candidates: number;
  suspects: Suspect[];
}

const CRASH_WINDOW = 10;
const FRAME_WINDOW = 3;
const WINDOW_DAYS = 14;
const MAX_DIFF_LINES = 150;

/** Parse `git blame --porcelain` into sha -> final line numbers. */
export function parseBlamePorcelain(out: string): Map<string, number[]> {
  const bySha = new Map<string, number[]>();
  for (const line of out.split("\n")) {
    const m = line.match(/^([0-9a-f]{40}) \d+ (\d+)/);
    if (!m) continue;
    const lines = bySha.get(m[1]) ?? [];
    lines.push(Number(m[2]));
    bySha.set(m[1], lines);
  }
  return bySha;
}

const LOG_FORMAT = "--format=%x1e%H%x1f%an%x1f%aI%x1f%s";

/** Parse `git log` output produced with LOG_FORMAT and --name-only. */
export function parseLog(out: string): CommitInfo[] {
  return out
    .split("\x1e")
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((chunk) => {
      const [header, ...files] = chunk.split("\n");
      const [sha, author, date, subject] = header.split("\x1f");
      return {
        sha,
        author,
        date,
        subject,
        files: files.map((f) => f.trim()).filter(Boolean),
      };
    });
}

async function blameAround(
  repo: Repo,
  sha: string,
  loc: StackLocation,
  radius: number
): Promise<Map<string, number[]>> {
  const start = Math.max(1, loc.line - radius);
  const end = loc.line + radius;
  const out = await repo
    .git(["blame", "--porcelain", "-L", `${start},${end}`, sha, "--", loc.path])
    .catch(async () =>
      // The range may run past EOF; retry with just the line itself.
      repo
        .git(["blame", "--porcelain", "-L", `${loc.line},${loc.line}`, sha, "--", loc.path])
        .catch(() => "")
    );
  return parseBlamePorcelain(out);
}

export async function commitDiff(
  repo: Repo,
  sha: string,
  file?: string,
  maxLines = MAX_DIFF_LINES
): Promise<string> {
  const args = ["show", "--format=", "--unified=3", "--no-color", sha];
  if (file) args.push("--", file);
  const out = await repo.git(args).catch(() => "");
  const lines = out.split("\n");
  return lines.length > maxLines
    ? `${lines.slice(0, maxLines).join("\n")}\n… (${lines.length - maxLines} more diff lines)`
    : out;
}

export async function findSuspects(
  repo: Repo,
  opts: {
    deployedSha: string;
    prevSha: string | null;
    errorTime: Date;
    /** In-app frames resolved to repo files, crash frame first. */
    stack: StackLocation[];
  }
): Promise<SuspectSearch> {
  const { deployedSha, prevSha, errorTime, stack } = opts;
  if (stack.length === 0) {
    return { mode: "time_window", range: "", candidates: 0, suspects: [] };
  }
  const files = [...new Set(stack.map((s) => s.path))];

  const useRange =
    prevSha !== null &&
    prevSha !== deployedSha &&
    (await repo.isAncestor(prevSha, deployedSha));

  const rangeArgs = useRange
    ? [`${prevSha}..${deployedSha}`]
    : [
        `--since=${Math.floor(errorTime.getTime() / 1000) - WINDOW_DAYS * 86400}`,
        deployedSha,
      ];
  const logOut = await repo
    .git(["log", LOG_FORMAT, "--name-only", "--no-merges", ...rangeArgs, "--", ...files])
    .catch(() => "");
  const candidates = parseLog(logOut);
  const range = useRange
    ? `${prevSha!.slice(0, 8)}..${deployedSha.slice(0, 8)}`
    : `last ${WINDOW_DAYS} days before the error`;

  if (candidates.length === 0) {
    return {
      mode: useRange ? "deploy_range" : "time_window",
      range,
      candidates: 0,
      suspects: [],
    };
  }

  const crash = stack[0];
  const crashBlame = await blameAround(repo, deployedSha, crash, CRASH_WINDOW);
  const frameBlames = await Promise.all(
    stack
      .slice(1, 3)
      .map((loc) => blameAround(repo, deployedSha, loc, FRAME_WINDOW))
  );

  const scored = candidates.map((c) => {
    let score = 0;
    const reasons: string[] = [];

    const crashLines = crashBlame.get(c.sha);
    if (crashLines) {
      const distance = Math.min(...crashLines.map((l) => Math.abs(l - crash.line)));
      score += 10 + (CRASH_WINDOW - distance);
      reasons.push(
        distance === 0
          ? `last changed the crashing line ${crash.path}:${crash.line}`
          : `last changed ${crash.path} within ${distance} lines of the crash`
      );
    }
    frameBlames.forEach((blame, i) => {
      if (blame.has(c.sha)) {
        score += 5;
        const loc = stack[i + 1];
        reasons.push(`last changed code near stack frame ${loc.path}:${loc.line}`);
      }
    });
    if (!crashLines && c.files.includes(crash.path)) {
      score += 3;
      reasons.push(`modified the crashing file ${crash.path}`);
    } else if (!crashLines && reasons.length === 0) {
      score += 1;
      reasons.push("modified a file in the stack trace");
    }
    return { ...c, score, reasons };
  });

  // Highest score first; git log order (newest first) breaks ties.
  const top = scored
    .map((s, order) => ({ s, order }))
    .sort((a, b) => b.s.score - a.s.score || a.order - b.order)
    .slice(0, 3)
    .map(({ s }) => s);

  const suspects = await Promise.all(
    top.map(async (s) => {
      const file = s.files.includes(crash.path)
        ? crash.path
        : files.find((f) => s.files.includes(f));
      return { ...s, diff: await commitDiff(repo, s.sha, file) };
    })
  );

  return {
    mode: useRange ? "deploy_range" : "time_window",
    range,
    candidates: candidates.length,
    suspects,
  };
}
