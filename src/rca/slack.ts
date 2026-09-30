/**
 * Post a finished RCA to Slack via an incoming webhook (SLACK_WEBHOOK_URL).
 */

import { query } from "../db/client.js";
import { config } from "../utils/config.js";
import { fileUrl } from "./github.js";

interface RcaRow {
  id: string;
  title: string;
  environment: string | null;
  repo: string;
  deployed_sha: string;
  crash_frame: { repoPath?: string; line?: number } | null;
  root_cause: string;
  fix: string;
  confidence: number;
  suspect_commit: {
    sha: string;
    author: string;
    subject: string;
    url: string;
    pr: { number: number; title: string; url: string } | null;
  } | null;
}

/** Escape text for Slack mrkdwn. */
function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function buildSlackMessage(rca: RcaRow, rcaUrl: string) {
  const lines: string[] = [];

  const crash = rca.crash_frame;
  if (crash?.repoPath) {
    const url = fileUrl(rca.repo, rca.deployed_sha, crash.repoPath, crash.line);
    lines.push(`*Crashed at* <${url}|${esc(crash.repoPath)}:${crash.line ?? "?"}>`);
  }

  const sc = rca.suspect_commit;
  if (sc) {
    const pr = sc.pr ? ` — <${sc.pr.url}|PR #${sc.pr.number}>` : "";
    lines.push(
      `*Likely introduced by* <${sc.url}|${sc.sha.slice(0, 7)}> "${esc(clip(sc.subject, 80))}" by ${esc(sc.author)}${pr}`
    );
  } else {
    lines.push("*Likely introduced by* — no single commit identified");
  }

  const confidence = `${Math.round(rca.confidence * 100)}%`;

  return {
    text: `Root cause found: ${clip(rca.title, 150)}`,
    blocks: [
      {
        type: "header",
        text: { type: "plain_text", text: clip(rca.title, 150) },
      },
      {
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: `${esc(rca.environment ?? "unknown env")} · ${esc(rca.repo)} · confidence ${confidence}`,
          },
        ],
      },
      { type: "section", text: { type: "mrkdwn", text: lines.join("\n") } },
      {
        type: "section",
        text: { type: "mrkdwn", text: `*Root cause*\n${esc(clip(rca.root_cause, 1500))}` },
      },
      {
        type: "section",
        text: { type: "mrkdwn", text: `*Fix*\n${esc(clip(rca.fix, 1000))}` },
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "View investigation" },
            url: rcaUrl,
          },
        ],
      },
    ],
  };
}

export async function notifyRca(rcaId: string): Promise<void> {
  if (!config.SLACK_WEBHOOK_URL) return;

  const result = await query<RcaRow>(
    `SELECT r.id, e.title, e.environment, r.repo, r.deployed_sha, r.crash_frame,
            r.root_cause, r.fix, r.confidence, r.suspect_commit
       FROM rcas r JOIN events e ON e.id = r.event_id
      WHERE r.id = $1 AND r.status = 'done'`,
    [rcaId]
  );
  const rca = result.rows[0];
  if (!rca) return;

  const url = `${config.PUBLIC_URL.replace(/\/$/, "")}/rca/${rca.id}`;
  const res = await fetch(config.SLACK_WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(buildSlackMessage(rca, url)),
  });
  if (!res.ok) {
    throw new Error(`Slack webhook returned ${res.status}: ${await res.text()}`);
  }
}
