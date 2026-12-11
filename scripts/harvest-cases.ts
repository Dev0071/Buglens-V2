/**
 * Harvest real eval cases from a public GitHub repo's closed issues.
 *
 *   npx tsx scripts/harvest-cases.ts --repo eslint/eslint [--package eslint] [--limit 30]
 *     [--extra "label:regression"]   extra GitHub search qualifiers
 *     [--check-fix 15642]            only print which fix it picks for one issue
 *
 * For each closed issue whose body contains a JavaScript stack trace that
 * runs through the repo's own code, it finds the commit that fixed it, picks
 * the release the reporter was running, proposes culprit commits (SZZ: blame
 * the lines the fix changed), and writes eval/cases/<id>.json with
 * status "candidate". Nothing counts until a human reviews it
 * (see eval/README.md). Existing case files are never overwritten.
 *
 * Set GITHUB_TOKEN (any token; public read is enough) for 5,000 requests/hour
 * instead of 60.
 */

import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";

process.env.DATABASE_URL ??= "postgres://unused@localhost/unused";
process.env.BUGLENS_ADMIN_TOKEN ??= "harvest-token-not-used-00";
process.env.LOG_LEVEL ??= "error";

const { openRepo } = await import("../src/rca/repo.js");
const { matchRepoPath } = await import("../src/rca/frames.js");
const { parseBlamePorcelain } = await import("../src/rca/suspects.js");
const { CASES_DIR, saveCase } = await import("../eval/real-case.js");
const { parseStack, namedIdentifier, crashLineMatches } = await import("../eval/stack-trace.js");
type Repo = Awaited<ReturnType<typeof openRepo>>;
type RealCase = import("../eval/real-case.js").RealCase;

const args = process.argv.slice(2);
const arg = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const repoName = arg("--repo");
if (!repoName) {
  console.error("Usage: npx tsx scripts/harvest-cases.ts --repo owner/name [--package name] [--limit 30]");
  process.exit(1);
}
const packages = (arg("--package") ?? repoName.split("/")[1]).split(",");
const limit = Number(arg("--limit") ?? 30);
const extraQuery = arg("--extra") ?? "";
const token = process.env.GITHUB_TOKEN;

// ---------------------------------------------------------------- GitHub API

async function gh<T>(pathAndQuery: string): Promise<T> {
  const res = await fetch(`https://api.github.com${pathAndQuery}`, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "buglens-harvester",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  if (res.status === 403 || res.status === 429) {
    const reset = res.headers.get("x-ratelimit-reset");
    throw new Error(
      `GitHub rate limit hit${reset ? ` (resets ${new Date(Number(reset) * 1000).toLocaleTimeString()})` : ""}. Set GITHUB_TOKEN.`
    );
  }
  if (!res.ok) throw new Error(`GitHub ${res.status} for ${pathAndQuery}`);
  return (await res.json()) as T;
}

interface Issue {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  created_at: string;
  closed_at?: string | null;
  pull_request?: unknown;
}

interface TimelineEvent {
  event: string;
  commit_id?: string | null;
  created_at?: string;
  source?: { issue?: { number: number; pull_request?: { merged_at: string | null }; repository?: { full_name: string } } };
}

function normalize(p: string): string {
  return p.replace(/\\/g, "/").replace(/^file:\/\/\/?/, "/");
}

/** Path inside the repo for a frame from `node_modules/<pkg>/...`, or null. */
function packageRelative(p: string): string | null {
  const norm = normalize(p);
  for (const pkg of packages) {
    const marker = `node_modules/${pkg}/`;
    const idx = norm.lastIndexOf(marker);
    if (idx >= 0) return norm.slice(idx + marker.length);
  }
  return null;
}

// ------------------------------------------------------------- git helpers

async function tagCommit(repo: Repo, tag: string): Promise<string | null> {
  return repo.git(["rev-parse", "--verify", "--quiet", `${tag}^{commit}`]).then((s) => s.trim() || null, () => null);
}

function versionFromIssue(body: string): string | null {
  for (const pkg of packages) {
    const esc = pkg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = body.match(new RegExp(`${esc}[^\\n\\d]{0,20}v?(\\d+\\.\\d+\\.\\d+)`, "i"));
    if (m) return m[1];
  }
  return body.match(/\bversion[^\n\d]{0,10}v?(\d+\.\d+\.\d+)/i)?.[1] ?? null;
}

const STABLE = /^(?:.*@|v)?(\d+)\.(\d+)\.(\d+)$/;

/** Stable release tags, newest version first (numeric, not string, order). */
async function releaseTags(repo: Repo): Promise<Array<{ tag: string; version: string }>> {
  const tags = (await repo.git(["tag", "--list"])).split("\n").filter(Boolean);
  return tags
    .map((tag) => ({ tag, m: tag.match(STABLE) }))
    .filter((t): t is { tag: string; m: RegExpMatchArray } => t.m !== null)
    .sort((a, b) => +b.m[1] - +a.m[1] || +b.m[2] - +a.m[2] || +b.m[3] - +a.m[3])
    .map((t) => ({ tag: t.tag, version: `${t.m[1]}.${t.m[2]}.${t.m[3]}` }));
}

/** A release's commit and the next lower release with the same naming scheme. */
async function releaseAt(repo: Repo, tags: Array<{ tag: string; version: string }>, idx: number) {
  const { tag, version } = tags[idx];
  const prefix = tag.slice(0, tag.length - version.length);
  const prev = tags.slice(idx + 1).find((t) => t.tag.startsWith(prefix) && t.tag.length - t.version.length === prefix.length);
  const sha = await tagCommit(repo, tag);
  if (!sha) return null;
  return { sha, tag, prevSha: prev ? await tagCommit(repo, prev.tag) : null };
}

/** The release named in the issue. */
async function releaseForVersion(repo: Repo, version: string) {
  const tags = await releaseTags(repo);
  const idx = tags.findIndex((t) => t.version === version);
  return idx < 0 ? null : releaseAt(repo, tags, idx);
}

/**
 * No usable version in the issue: the newest release that is in the fix's
 * history (same line of development), doesn't contain the fix, and was
 * published before the issue — what the reporter most likely ran.
 */
async function releaseBefore(repo: Repo, before: Date, fixSha: string) {
  const tags = await releaseTags(repo);
  for (let i = 0; i < Math.min(tags.length, 200); i++) {
    const sha = await tagCommit(repo, tags[i].tag);
    if (!sha || sha === fixSha) continue;
    if (!(await repo.isAncestor(sha, fixSha))) continue;
    const date = new Date((await repo.git(["show", "-s", "--format=%cI", sha])).trim());
    if (date > before) continue;
    return releaseAt(repo, tags, i);
  }
  return null;
}

const NON_SOURCE = /(^|\/)(tests?|__tests__|spec|docs?|fixtures?|examples?)\/|\.(test|spec)\.[jt]sx?$|\.(md|json|ya?ml|lock|snap)$|(^|\/)CHANGELOG/i;

/**
 * SZZ: commits that last touched the lines the fix removed or changed (and,
 * for pure additions, the line the addition follows), plus whoever last
 * touched the crash line. Only commits contained in the deployed code and
 * older than the report are kept.
 */
async function szzCandidates(
  repo: Repo,
  fixSha: string,
  deployedSha: string,
  crash: { file: string; line: number } | null,
  before: Date
): Promise<Array<{ sha: string; hits: number; subject: string }>> {
  const parent = (await repo.git(["rev-parse", `${fixSha}^1`])).trim();
  const diff = await repo.git(["diff", "-U0", "--no-color", parent, fixSha]);
  const counts = new Map<string, number>();
  const add = (blame: string) => {
    for (const [sha, lines] of parseBlamePorcelain(blame)) {
      counts.set(sha, (counts.get(sha) ?? 0) + lines.length);
    }
  };

  let file: string | null = null;
  for (const line of diff.split("\n")) {
    const f = line.match(/^--- a\/(.+)$/);
    if (f) {
      file = NON_SOURCE.test(f[1]) ? null : f[1];
      continue;
    }
    if (line.startsWith("--- /dev/null")) file = null;
    const hunk = line.match(/^@@ -(\d+)(?:,(\d+))? /);
    if (!hunk || !file) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    const [from, to] = count > 0 ? [start, start + count - 1] : [start, start];
    if (from < 1) continue;
    add(await repo.git(["blame", "--porcelain", "-L", `${from},${to}`, parent, "--", file]).catch(() => ""));
  }
  if (crash) {
    add(
      await repo
        .git(["blame", "--porcelain", "-L", `${crash.line},${crash.line}`, deployedSha, "--", crash.file])
        .catch(() => "")
    );
  }

  const out: Array<{ sha: string; hits: number; subject: string }> = [];
  for (const [sha, hits] of [...counts].sort((a, b) => b[1] - a[1])) {
    if (!(await repo.isAncestor(sha, deployedSha))) continue;
    const [date, subject] = (await repo.git(["show", "-s", "--format=%aI%x1f%s", sha])).trim().split("\x1f");
    if (new Date(date) > before) continue;
    out.push({ sha, hits, subject });
    if (out.length === 3) break;
  }
  return out;
}

// -------------------------------------------------------------------- main

/** Matches "fix #N", "fixes owner/repo#N", "closed #N", "resolves #N"... but not "re #N" or "see #N". */
const closingRef = (n: number) =>
  new RegExp(String.raw`\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?)\b[:\s]+(?:[\w.-]+\/[\w.-]+)?#${n}\b`, "i");

interface FixClaim {
  sha: string;
  title: string;
  url: string;
  at: Date;
  /** Says it fixes this issue (closing keyword, or it closed the issue). */
  keyword: boolean;
  label: string;
}

/**
 * Pick the change that fixed the issue:
 * 1. keep changes that say they fix it (closing keyword, or the commit that closed it);
 * 2. of those, take the earliest: the one that stopped the crash the reporter hit,
 *    not a later follow-up that mentions the issue;
 * 3. if none says so, take the last change merged before the issue was closed, and flag it;
 * 4. list any other claimants in the review notes so the reviewer decides.
 */
async function findFix(
  repo: Repo,
  issue: Issue
): Promise<{ sha: string; title: string; url: string; note: string } | null> {
  const timeline = await gh<TimelineEvent[]>(`/repos/${repoName}/issues/${issue.number}/timeline?per_page=100`);
  const closing = closingRef(issue.number);
  const head = (await repo.git(["rev-parse", "origin/HEAD"]).catch(() => "")).trim();
  const claims: FixClaim[] = [];
  const seen = new Set<string>();

  // Commits that closed or referenced the issue, if they reached the default branch.
  for (const e of timeline) {
    if ((e.event !== "closed" && e.event !== "referenced") || !e.commit_id || seen.has(e.commit_id)) continue;
    seen.add(e.commit_id);
    const sha = await repo.ensureCommit(e.commit_id);
    if (!sha) continue;
    if (head && !(await repo.isAncestor(sha, head))) continue; // unmerged branch or fork
    const [date, subject, body] = (await repo.git(["show", "-s", "--format=%cI%x1f%s%x1f%b", sha])).split("\x1f");
    claims.push({
      sha,
      title: subject.trim(),
      url: `https://github.com/${repoName}/commit/${sha}`,
      at: new Date(date.trim()),
      keyword: e.event === "closed" || closing.test(`${subject}\n${body}`),
      label: `commit ${sha.slice(0, 8)}`,
    });
  }

  // Merged PRs in this repo that cross-reference the issue.
  for (const e of timeline) {
    const src = e.source?.issue;
    if (e.event !== "cross-referenced" || !src?.pull_request?.merged_at || src.repository?.full_name !== repoName) continue;
    const pr = await gh<{
      number: number;
      merge_commit_sha: string | null;
      title: string;
      body: string | null;
      html_url: string;
      merged_at: string;
    }>(`/repos/${repoName}/pulls/${src.number}`);
    if (!pr.merge_commit_sha || seen.has(pr.merge_commit_sha)) continue;
    seen.add(pr.merge_commit_sha);
    let text = `${pr.title}\n${pr.body ?? ""}`;
    if (!closing.test(text)) {
      const commits = await gh<Array<{ commit: { message: string } }>>(
        `/repos/${repoName}/pulls/${pr.number}/commits?per_page=100`
      );
      text += "\n" + commits.map((c) => c.commit.message).join("\n");
    }
    claims.push({
      sha: pr.merge_commit_sha,
      title: pr.title,
      url: pr.html_url,
      at: new Date(pr.merged_at),
      keyword: closing.test(text),
      label: `PR #${pr.number}`,
    });
  }

  if (claims.length === 0) return null;
  claims.sort((a, b) => a.at.getTime() - b.at.getTime());
  const day = (c: FixClaim) => c.at.toISOString().slice(0, 10);

  const claimants = claims.filter((c) => c.keyword);
  if (claimants.length > 0) {
    const [pick, ...others] = claimants;
    const note = others.length
      ? `Fix: ${pick.label} (${day(pick)}), the earliest of several changes that say they fix #${issue.number}; ` +
        `also: ${others.map((c) => `${c.label} (${day(c)})`).join(", ")}. Check the chosen one stopped the crash.`
      : "";
    return { sha: pick.sha, title: pick.title, url: pick.url, note };
  }

  const closedAt = issue.closed_at ? new Date(issue.closed_at) : null;
  const before = closedAt ? claims.filter((c) => c.at <= closedAt) : [];
  const pick = before.length ? before[before.length - 1] : claims[0];
  return {
    sha: pick.sha,
    title: pick.title,
    url: pick.url,
    note: `No change says it fixes #${issue.number}: ${pick.label} (${day(pick)}) was chosen by timing. Verify the fix.`,
  };
}

async function harvestIssue(repo: Repo, files: Map<string, string[]>, issue: Issue): Promise<string> {
  const id = `${repoName!.replace("/", "-")}-${issue.number}`;
  if (existsSync(path.join(CASES_DIR, `${id}.json`))) return "exists";

  const stack = parseStack(issue.body ?? "");
  if (!stack) return "no stack trace";
  const inRepo = stack.frames.filter((f) => packageRelative(f.path) || !normalize(f.path).includes("node_modules/"));
  if (!inRepo.some((f) => packageRelative(f.path))) return "no frames in this package";

  const fix = await findFix(repo, issue);
  if (!fix) return "no fix commit found";
  const fixSha = await repo.ensureCommit(fix.sha);
  if (!fixSha) return `fix ${fix.sha.slice(0, 8)} not in repo`;
  const fixParent = (await repo.git(["rev-parse", `${fixSha}^1`])).trim();

  // The code the reporter ran: their release if we can find it, else the fix's parent.
  let deployed = { sha: fixParent, source: "parent of the fix commit (reporter's version unknown)", prevSha: null as string | null };
  const version = versionFromIssue(issue.body ?? "");
  const named = version ? await releaseForVersion(repo, version) : null;
  if (named && !(await repo.isAncestor(fixSha, named.sha))) {
    deployed = { sha: named.sha, source: `release ${named.tag} (named in the issue)`, prevSha: named.prevSha };
  } else {
    const latest = await releaseBefore(repo, new Date(issue.created_at), fixSha);
    if (latest) {
      deployed = { sha: latest.sha, source: `release ${latest.tag} (latest before the issue)`, prevSha: latest.prevSha };
    }
  }

  let repoFiles = files.get(deployed.sha);
  if (!repoFiles) {
    repoFiles = await repo.listFiles(deployed.sha);
    files.set(deployed.sha, repoFiles);
  }

  // Sentry frames are oldest-first; only frames that map into the repo are in-app.
  const sentryFrames = [...stack.frames].reverse().map((f) => {
    const rel = packageRelative(f.path);
    const repoPath = rel ? matchRepoPath(rel, repoFiles!) : null;
    return {
      filename: repoPath ?? normalize(f.path),
      abs_path: repoPath ?? normalize(f.path),
      lineno: f.line,
      colno: f.column,
      function: f.fn ?? undefined,
      in_app: repoPath !== null,
    };
  });
  const crashFrame = [...sentryFrames].reverse().find((f) => f.in_app);
  if (!crashFrame) return "stack frames don't match repo files";

  const content = await repo.readFile(deployed.sha, crashFrame.filename).catch(() => "");
  const lineText = content.split("\n")[crashFrame.lineno - 1];
  if (lineText === undefined) return "crash line beyond end of file (version mismatch)";
  const ident = namedIdentifier(stack.value);
  const lineCheck = crashLineMatches(lineText, stack.value) ? "matches" : "unverified";

  const diffFiles = (await repo.git(["diff", "--name-only", fixParent, fixSha])).split("\n").filter(Boolean);
  const fixFiles = diffFiles.filter((f) => !NON_SOURCE.test(f));
  if (fixFiles.length === 0) return "fix changes no source files";

  const occurredAt = new Date(issue.created_at);
  const culprits = await szzCandidates(
    repo,
    fixSha,
    deployed.sha,
    { file: crashFrame.filename, line: crashFrame.lineno },
    occurredAt
  );
  const fixTitle = fix.title || (await repo.git(["show", "-s", "--format=%s", fixSha])).trim();

  // Did a culprit ship in this deploy (regression), or is the bug older (latent)?
  let regression: boolean | null = null;
  if (deployed.prevSha && culprits.length > 0) {
    regression = false;
    for (const x of culprits) {
      if (!(await repo.isAncestor(x.sha, deployed.prevSha))) regression = true;
    }
  }

  const c: RealCase = {
    id,
    status: "candidate",
    review_notes: [
      fix.note,
      lineCheck === "unverified"
        ? `Crash line doesn't match the error${ident ? ` (no '${ident}')` : ""}: the reporter may have run another version.`
        : "",
      deployed.prevSha ? "" : "No previous release found: suspects will use the 14-day window.",
      regression === false ? "Latent bug: every SZZ culprit predates the previous release, so 'no suspect' is accepted." : "",
      regression === true ? "Regression: a culprit shipped in the deploy range." : "",
      culprits.length
        ? `SZZ candidates: ${culprits.map((x) => `${x.sha.slice(0, 8)} "${x.subject}" (${x.hits} lines)`).join("; ")}`
        : "SZZ found no culprit in the deployed code.",
    ]
      .filter(Boolean)
      .join(" "),
    repo: repoName!,
    issue_url: issue.html_url,
    issue_title: issue.title,
    occurred_at: issue.created_at,
    deployed_sha: deployed.sha,
    deployed_sha_source: deployed.source,
    previous_deploy_sha: deployed.prevSha,
    event: {
      event_id: `harvest-${id}`,
      timestamp: occurredAt.getTime() / 1000,
      environment: "production",
      level: "error",
      platform: "node",
      exception: { values: [{ type: stack.type, value: stack.value, stacktrace: { frames: sentryFrames } }] },
    },
    crash: { file: crashFrame.filename, line: crashFrame.lineno, text: lineText.trim(), line_check: lineCheck },
    expected: {
      root_cause: `DRAFT (rewrite as the mechanism): fixed by "${fixTitle}". Issue: "${issue.title}".`,
      culprit_shas: culprits.map((x) => x.sha),
      accept_no_suspect: culprits.length === 0 || regression === false,
      regression,
      fix_sha: fixSha,
      fix_url: fix.url,
      fix_title: fixTitle,
      fix_files: fixFiles,
    },
  };
  saveCase(c);
  return `candidate → eval/cases/${id}.json${lineCheck === "matches" ? "" : " (line unverified)"}`;
}

async function main() {
  mkdirSync(CASES_DIR, { recursive: true });
  console.log(`Cloning/fetching ${repoName}…`);
  const repo = await openRepo(repoName!);

  // --check-fix N: print which fix the harvester picks for one issue, write nothing.
  const checkFix = arg("--check-fix");
  if (checkFix) {
    const issue = await gh<Issue>(`/repos/${repoName}/issues/${checkFix}`);
    const fix = await findFix(repo, issue);
    console.log(fix ? `#${checkFix} → ${fix.sha.slice(0, 9)} ${fix.title}\n${fix.url}\n${fix.note}` : `#${checkFix}: no fix found`);
    return;
  }

  const q = encodeURIComponent(
    `repo:${repoName} is:issue is:closed reason:completed "Error:" "    at " in:body ${extraQuery}`.trim()
  );
  const search = await gh<{ total_count: number; items: Issue[] }>(
    `/search/issues?q=${q}&sort=created&order=desc&per_page=${Math.min(limit, 100)}`
  );
  console.log(`${search.total_count} closed issues mention a stack trace; checking ${search.items.length}.\n`);

  const files = new Map<string, string[]>();
  let made = 0;
  for (const issue of search.items) {
    if (issue.pull_request) continue;
    let outcome: string;
    try {
      outcome = await harvestIssue(repo, files, issue);
    } catch (err) {
      outcome = `error: ${(err as Error).message}`;
      if (/rate limit/.test(outcome)) {
        console.log(`#${issue.number}  ${outcome}`);
        break;
      }
    }
    if (outcome.startsWith("candidate")) made++;
    console.log(`#${String(issue.number).padEnd(6)} ${outcome.padEnd(48)} ${issue.title.slice(0, 60)}`);
  }
  console.log(`\n${made} new candidate case(s). Review them before they count: see eval/README.md.`);
}

await main();
