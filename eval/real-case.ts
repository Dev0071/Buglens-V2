/**
 * A real eval case: an error someone reported on a public repo, the code
 * version they ran, and what actually fixed it.
 *
 * Cases start as `candidate` (written by scripts/harvest-cases.ts) and only
 * count toward the launch gate once a human has reviewed them and set
 * `status: "verified"` — see eval/README.md.
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface RealCase {
  id: string;
  status: "candidate" | "verified" | "rejected";
  /** Why a reviewer rejected it, or what to double-check. */
  review_notes: string;

  repo: string; // owner/name on GitHub
  issue_url: string;
  issue_title: string;
  /** When the reporter hit the error (issue creation time). */
  occurred_at: string;

  /** Code the reporter was running: a release tag's commit, else the fix's parent. */
  deployed_sha: string;
  deployed_sha_source: string;
  /** The release before `deployed_sha`, if tags exist. Gives a real deploy range. */
  previous_deploy_sha: string | null;

  /** Sentry-shaped event built from the stack trace in the issue. */
  event: Record<string, unknown>;
  /** The crash line as it reads at deployed_sha, for the reviewer. */
  crash: { file: string; line: number; text: string; line_check: "matches" | "unverified" };

  expected: {
    /** Written by the reviewer: the mechanism, in 1-3 sentences. Draft from the fix until reviewed. */
    root_cause: string;
    /** Commits that introduced the bug (SZZ candidates, confirmed by the reviewer). Empty = unknown. */
    culprit_shas: string[];
    /** true when "no suspect commit" is also an acceptable answer. */
    accept_no_suspect: boolean;
    /**
     * true: a culprit shipped in the deploy range (previous release → deployed),
     * so the deploy-range suspect ranking should find it. false: the bug is
     * older than the previous release (latent); blaming a recent commit is wrong.
     * null: unknown (no previous release or no culprit).
     */
    regression: boolean | null;
    fix_sha: string;
    fix_url: string;
    fix_title: string;
    fix_files: string[];
  };
}

export const CASES_DIR = path.resolve("eval/cases");

export function loadCases(opts: { includeCandidates: boolean }): RealCase[] {
  let files: string[] = [];
  try {
    files = readdirSync(CASES_DIR).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  return files
    .map((f) => JSON.parse(readFileSync(path.join(CASES_DIR, f), "utf8")) as RealCase)
    .filter((c) => c.status === "verified" || (opts.includeCandidates && c.status === "candidate"))
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function saveCase(c: RealCase): string {
  const file = path.join(CASES_DIR, `${c.id}.json`);
  writeFileSync(file, `${JSON.stringify(c, null, 2)}\n`);
  return file;
}
