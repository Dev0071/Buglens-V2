/**
 * Build a throwaway git repo with a scripted history for tests.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Repo } from "../../src/rca/repo.js";

export interface FixtureRepo {
  repo: Repo;
  dir: string;
  /** Write files and commit; returns the full SHA. */
  commit(
    message: string,
    files: Record<string, string>,
    opts?: { author?: string; date?: string }
  ): string;
  cleanup(): void;
}

export function createFixtureRepo(): FixtureRepo {
  const dir = mkdtempSync(path.join(os.tmpdir(), "buglens-test-"));
  const git = (args: string[], env: NodeJS.ProcessEnv = {}) =>
    execFileSync("git", args, {
      cwd: dir,
      env: { ...process.env, ...env },
      encoding: "utf8",
    });

  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  git(["config", "commit.gpgsign", "false"]);

  return {
    repo: new Repo("acme/app", dir),
    dir,
    commit(message, files, opts = {}) {
      for (const [file, content] of Object.entries(files)) {
        const full = path.join(dir, file);
        mkdirSync(path.dirname(full), { recursive: true });
        writeFileSync(full, content);
      }
      git(["add", "-A"]);
      const date = opts.date ?? new Date().toISOString();
      const [name, email] = (opts.author ?? "Test <test@example.com>")
        .match(/^(.*) <(.*)>$/)!
        .slice(1);
      git(["commit", "-q", "-m", message], {
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
        GIT_AUTHOR_NAME: name,
        GIT_AUTHOR_EMAIL: email,
      });
      return git(["rev-parse", "HEAD"]).trim();
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A file with `n` numbered filler lines, with overrides at given line numbers. */
export function lines(n: number, overrides: Record<number, string> = {}): string {
  return Array.from({ length: n }, (_, i) => overrides[i + 1] ?? `// line ${i + 1}`).join("\n");
}
