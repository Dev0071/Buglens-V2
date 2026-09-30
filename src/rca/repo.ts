/**
 * Local git access for the investigation agent.
 *
 * Each repo is kept as a bare partial clone under REPO_CACHE_DIR and fetched
 * before every RCA. Every read (files, grep, blame, log, diffs) runs against
 * a specific commit, so the agent sees the code that was deployed — not
 * whatever is on the default branch now.
 *
 * All git calls use execFile (no shell) with validated paths/revisions.
 */

import { execFile } from "node:child_process";
import { mkdir, access } from "node:fs/promises";
import path from "node:path";
import { config } from "../utils/config.js";
import { logger } from "../utils/logger.js";

const GIT_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 20 * 1024 * 1024;
// Skip only large blobs: a blob-less clone makes `git blame` fetch every
// historical version one by one (~20s per file); source files stay local.
const CLONE_FILTER = "--filter=blob:limit=512k";

export class GitError extends Error {}

const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REV = /^[0-9a-f]{4,40}$/i;

export function isValidRepoName(repo: string): boolean {
  return REPO_NAME.test(repo);
}

export function isValidRev(rev: string): boolean {
  return REV.test(rev);
}

/** Reject absolute paths, traversal and option-looking paths. */
export function isSafeRepoPath(p: string): boolean {
  if (!p || p.startsWith("-") || p.startsWith("/") || p.includes("\0")) {
    return false;
  }
  return !path.posix.normalize(p).split("/").includes("..");
}

function authEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
  };
  if (config.GITHUB_TOKEN) {
    // Passed per-process so the token is never written into .git/config.
    const basic = Buffer.from(`x-access-token:${config.GITHUB_TOKEN}`).toString(
      "base64"
    );
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraHeader";
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${basic}`;
  }
  return env;
}

/**
 * Run git. With `noMatchOk`, exit code 1 with no stderr (how `git grep`
 * reports "no matches") resolves to "" instead of rejecting.
 */
function run(
  args: string[],
  cwd?: string,
  opts: { noMatchOk?: boolean } = {}
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        env: authEnv(),
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: MAX_OUTPUT_BYTES,
      },
      (error, stdout, stderr) => {
        if (error) {
          if (opts.noMatchOk && error.code === 1 && !stderr.trim()) {
            resolve("");
            return;
          }
          reject(
            new GitError(
              `git ${args[0]} failed: ${(stderr || error.message).trim().slice(0, 500)}`
            )
          );
          return;
        }
        resolve(stdout);
      }
    );
  });
}

// One fetch at a time per repo; concurrent RCAs share the in-flight fetch.
const inflight = new Map<string, Promise<void>>();

/**
 * A synced local repo. Created by `openRepo`.
 */
export class Repo {
  constructor(
    readonly name: string,
    readonly dir: string
  ) {}

  git(args: string[], opts?: { noMatchOk?: boolean }): Promise<string> {
    return run(args, this.dir, opts);
  }

  async commitExists(rev: string): Promise<boolean> {
    if (!isValidRev(rev)) return false;
    try {
      await this.git(["cat-file", "-e", `${rev}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  }

  /** Expand an abbreviated SHA to the full one. */
  async resolveRev(rev: string): Promise<string | null> {
    if (!(await this.commitExists(rev))) return null;
    return (await this.git(["rev-parse", `${rev}^{commit}`])).trim();
  }

  /** Try harder to find a commit that may not be on a branch (e.g. a preview deploy). */
  async ensureCommit(rev: string): Promise<string | null> {
    const found = await this.resolveRev(rev);
    if (found) return found;
    if (!isValidRev(rev) || rev.length < 40) return null;
    try {
      await this.git(["fetch", CLONE_FILTER, "origin", rev]);
    } catch {
      return null;
    }
    return this.resolveRev(rev);
  }

  async isAncestor(ancestor: string, of: string): Promise<boolean> {
    try {
      await this.git(["merge-base", "--is-ancestor", ancestor, of]);
      return true;
    } catch {
      return false;
    }
  }

  /** Last commit on the default branch at or before `when`. */
  async commitAtTime(when: Date): Promise<string | null> {
    const out = await this.git([
      "rev-list",
      "-1",
      `--before=${Math.floor(when.getTime() / 1000)}`,
      "refs/remotes/origin/HEAD",
    ]).catch(() => "");
    return out.trim() || null;
  }

  async listFiles(sha: string): Promise<string[]> {
    const out = await this.git(["ls-tree", "-r", "--name-only", sha]);
    return out.split("\n").filter(Boolean);
  }

  async readFile(sha: string, filePath: string): Promise<string> {
    if (!isSafeRepoPath(filePath)) {
      throw new GitError(`Invalid path: ${filePath}`);
    }
    return this.git(["show", `${sha}:${filePath}`]);
  }
}

/**
 * Clone (first time) or fetch the repo, and return a handle to it.
 */
export async function openRepo(repoName: string): Promise<Repo> {
  if (!isValidRepoName(repoName)) {
    throw new GitError(`Invalid repo name: ${repoName}`);
  }
  const dir = path.resolve(config.REPO_CACHE_DIR, repoName.replace("/", "__"));

  let pending = inflight.get(dir);
  if (!pending) {
    pending = syncRepo(repoName, dir).finally(() => inflight.delete(dir));
    inflight.set(dir, pending);
  }
  await pending;
  return new Repo(repoName, dir);
}

async function syncRepo(repoName: string, dir: string): Promise<void> {
  const url = `https://github.com/${repoName}.git`;
  const exists = await access(path.join(dir, "HEAD"))
    .then(() => true)
    .catch(() => false);

  const started = Date.now();
  if (!exists) {
    await mkdir(path.dirname(dir), { recursive: true });
    await run(["clone", "--bare", CLONE_FILTER, url, dir]);
    // Bare clones don't set up remote-tracking refs; do it so the
    // fetch below keeps branches under refs/remotes/origin/*.
    await run(
      ["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
      dir
    );
  }
  await run(["fetch", "--prune", "--tags", CLONE_FILTER, "origin"], dir);
  await run(["remote", "set-head", "origin", "--auto"], dir).catch(() => "");
  logger.debug(
    { repo: repoName, ms: Date.now() - started, cloned: !exists },
    "Repo synced"
  );
}
