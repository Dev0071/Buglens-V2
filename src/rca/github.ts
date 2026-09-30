import { config } from "../utils/config.js";
import { logger } from "../utils/logger.js";

export interface PullRequestRef {
  number: number;
  title: string;
  url: string;
}

export function commitUrl(repo: string, sha: string): string {
  return `https://github.com/${repo}/commit/${sha}`;
}

export function fileUrl(repo: string, sha: string, path: string, line?: number): string {
  return `https://github.com/${repo}/blob/${sha}/${path}${line ? `#L${line}` : ""}`;
}

/** The PR that merged a commit, if GitHub knows one. Best-effort. */
export async function findPullRequest(
  repo: string,
  sha: string
): Promise<PullRequestRef | null> {
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/commits/${sha}/pulls`, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "buglens",
        ...(config.GITHUB_TOKEN ? { Authorization: `Bearer ${config.GITHUB_TOKEN}` } : {}),
      },
    });
    if (!res.ok) return null;
    const pulls = (await res.json()) as Array<{
      number: number;
      title: string;
      html_url: string;
      merged_at: string | null;
    }>;
    const pr = pulls.find((p) => p.merged_at) ?? pulls[0];
    return pr ? { number: pr.number, title: pr.title, url: pr.html_url } : null;
  } catch (err) {
    logger.debug({ err, repo, sha }, "PR lookup failed");
    return null;
  }
}
