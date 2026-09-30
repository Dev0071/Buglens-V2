/**
 * One RCA, end to end: stored event -> deployed commit -> analysis -> stored
 * result -> Slack.
 */

import crypto from "node:crypto";
import { query } from "../db/client.js";
import { config } from "../utils/config.js";
import { logger } from "../utils/logger.js";
import type { SentryEventPayload } from "../types/sentry.js";
import { analyze, type Analysis } from "./analyze.js";
import { crashFrame, extractFrames } from "./frames.js";
import { openRepo, isValidRev, type Repo } from "./repo.js";
import { notifyRca } from "./slack.js";
import { commitUrl, findPullRequest } from "./github.js";

interface EventRow {
  id: string;
  signature: string;
  project: string | null;
  environment: string | null;
  release: string | null;
  occurred_at: Date;
  payload: SentryEventPayload;
}

export function repoForProject(project: string | null): string | null {
  if (project && config.REPO_MAP[project]) return config.REPO_MAP[project];
  return config.GITHUB_REPO ?? null;
}

/** Hex tokens in a release name that could be a commit SHA ("web@1a2b3c4d"). */
export function shaCandidatesFromRelease(release: string | null): string[] {
  if (!release) return [];
  return release.split(/[@+\-_/:\s]/).filter((part) => /^[0-9a-f]{7,40}$/i.test(part));
}

async function resolveDeployedSha(
  repo: Repo,
  event: EventRow
): Promise<{ sha: string; source: string; prevSha: string | null } | null> {
  const env = event.environment ?? "production";
  const deploys = await query<{ sha: string }>(
    `SELECT sha FROM deployments
      WHERE repo = $1 AND environment = $2 AND deployed_at <= $3
      ORDER BY deployed_at DESC LIMIT 2`,
    [repo.name, env, event.occurred_at]
  );
  if (deploys.rows[0]) {
    const sha = await repo.ensureCommit(deploys.rows[0].sha);
    if (sha) {
      const prev = deploys.rows[1] ? await repo.ensureCommit(deploys.rows[1].sha) : null;
      return { sha, source: "from deploy tracking", prevSha: prev };
    }
  }

  for (const candidate of shaCandidatesFromRelease(event.release)) {
    const sha = await repo.ensureCommit(candidate);
    if (sha) return { sha, source: `from release "${event.release}"`, prevSha: null };
  }

  const approx = await repo.commitAtTime(event.occurred_at);
  if (approx) {
    return {
      sha: approx,
      source: "approximated: default branch at the time of the error",
      prevSha: null,
    };
  }
  return null;
}

function cacheKey(event: EventRow): string {
  const crash = crashFrame(extractFrames(event.payload));
  return crypto
    .createHash("sha256")
    .update(
      [event.signature, event.release ?? "", crash?.rawPath ?? "", crash?.line ?? ""].join("\0")
    )
    .digest("hex");
}

async function reuseEarlierRca(rcaId: string, key: string): Promise<boolean> {
  const result = await query(
    `UPDATE rcas AS r SET
        status = 'done', repo = p.repo, deployed_sha = p.deployed_sha,
        deployed_sha_source = p.deployed_sha_source, prev_sha = p.prev_sha,
        crash_frame = p.crash_frame, suspect_search = p.suspect_search,
        root_cause = p.root_cause, suspect_commit = p.suspect_commit, fix = p.fix,
        confidence = p.confidence, evidence = p.evidence,
        investigation = p.investigation, notes = p.notes, model = p.model,
        reused_from = p.id, cache_key = $2, completed_at = now()
       FROM (SELECT * FROM rcas WHERE cache_key = $2 AND status = 'done'
              AND id <> $1 ORDER BY completed_at DESC LIMIT 1) AS p
      WHERE r.id = $1`,
    [rcaId, key]
  );
  return (result.rowCount ?? 0) > 0;
}

async function fail(rcaId: string, message: string): Promise<void> {
  logger.warn({ rcaId, message }, "RCA failed");
  await query(
    `UPDATE rcas SET status = 'failed', error = $2, completed_at = now() WHERE id = $1`,
    [rcaId, message]
  );
}

export async function runRca(rcaId: string): Promise<void> {
  const rows = await query<EventRow & { rca_status: string }>(
    `SELECT e.id, e.signature, e.project, e.environment, e.release, e.occurred_at,
            e.payload, r.status AS rca_status
       FROM rcas r JOIN events e ON e.id = r.event_id
      WHERE r.id = $1`,
    [rcaId]
  );
  const event = rows.rows[0];
  if (!event) throw new Error(`RCA ${rcaId} not found`);
  if (event.rca_status === "done") return;

  await query(
    `UPDATE rcas SET status = 'running', started_at = now(), error = NULL WHERE id = $1`,
    [rcaId]
  );

  const key = cacheKey(event);
  if (await reuseEarlierRca(rcaId, key)) {
    logger.info({ rcaId }, "Reused RCA from an identical earlier error");
    return;
  }

  const repoName = repoForProject(event.project);
  if (!repoName) {
    return fail(rcaId, "No repository configured. Set GITHUB_REPO (or REPO_MAP for multiple projects).");
  }

  let repo: Repo;
  try {
    repo = await openRepo(repoName);
  } catch (err) {
    return fail(rcaId, `Could not fetch ${repoName}: ${(err as Error).message}`);
  }

  const deployed = await resolveDeployedSha(repo, event);
  if (!deployed) {
    return fail(rcaId, `Could not determine which commit of ${repoName} was deployed`);
  }

  let analysis: Analysis;
  try {
    analysis = await analyze(
      {
        repo,
        event: event.payload,
        deployedSha: deployed.sha,
        shaSource: deployed.source,
        prevSha: deployed.prevSha,
        occurredAt: new Date(event.occurred_at),
      },
      async (prep) => {
        await query(
          `UPDATE rcas SET repo = $2, deployed_sha = $3, deployed_sha_source = $4,
                  prev_sha = $5, crash_frame = $6, suspect_search = $7, cache_key = $8
            WHERE id = $1`,
          [
            rcaId,
            repoName,
            deployed.sha,
            deployed.source,
            deployed.prevSha,
            prep.crash ? JSON.stringify(prep.crash) : null,
            JSON.stringify(prep.suspects),
            key,
          ]
        );
      }
    );
  } catch (err) {
    return fail(rcaId, `Investigation failed: ${(err as Error).message}`);
  }

  const { result } = analysis;
  const common = [
    rcaId,
    JSON.stringify(result.transcript),
    JSON.stringify(result.notes),
    result.model,
    JSON.stringify(result.usage),
  ];

  if (!result.submission) {
    await query(
      `UPDATE rcas SET investigation = $2, notes = $3, model = $4, usage = $5 WHERE id = $1`,
      common
    );
    return fail(rcaId, result.failure ?? "Investigation produced no answer");
  }

  const s = result.submission;
  let suspectCommit: Record<string, unknown> | null = null;
  if (s.suspect_commit_sha && isValidRev(s.suspect_commit_sha)) {
    const [meta, pr] = await Promise.all([
      repo.git(["show", "-s", "--format=%H%x1f%an%x1f%aI%x1f%s", s.suspect_commit_sha]),
      findPullRequest(repoName, s.suspect_commit_sha),
    ]);
    const [sha, author, date, subject] = meta.trim().split("\x1f");
    suspectCommit = { sha, author, date, subject, url: commitUrl(repoName, sha), pr };
  }

  await query(
    `UPDATE rcas SET status = 'done', investigation = $2, notes = $3, model = $4, usage = $5,
            root_cause = $6, suspect_commit = $7, fix = $8, confidence = $9, evidence = $10,
            completed_at = now()
      WHERE id = $1`,
    [
      ...common,
      s.root_cause,
      suspectCommit ? JSON.stringify(suspectCommit) : null,
      s.fix,
      s.confidence,
      JSON.stringify(s.evidence),
    ]
  );

  logger.info(
    {
      rcaId,
      toolCalls: result.transcript.length,
      costUsd: result.usage.costUsd,
      suspect: s.suspect_commit_sha,
    },
    "RCA complete"
  );

  await notifyRca(rcaId).catch((err) =>
    logger.warn({ err, rcaId }, "Slack notification failed")
  );
}
