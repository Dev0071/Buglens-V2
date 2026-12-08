/**
 * Send an error to a running Buglens the way Sentry would, to try the whole
 * pipeline locally without a Sentry project.
 *
 *   npm run send-event -- --case Automattic-mongoose-15642     # a harvested case
 *   npm run send-event -- --file my-event.json                 # a raw Sentry event
 *   npm run send-event -- --case <id> --url http://localhost:3000
 *
 * The case's repo must be the one Buglens investigates: set GITHUB_REPO (or
 * REPO_MAP) to it in .env. For a case, the reporter's release and the one
 * before it are registered as deploys first (POST /api/deploys), so Buglens
 * sees the same deploy range CI tracking would give it. Each send gets a
 * fresh issue id so the 24-hour cooldown doesn't swallow repeats.
 */

import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

dotenv.config();

const args = process.argv.slice(2);
const arg = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const base = (arg("--url") ?? process.env.PUBLIC_URL ?? "http://localhost:3000").replace(/\/$/, "");

const token = process.env.BUGLENS_ADMIN_TOKEN ?? "";

async function trackDeploy(repo: string, sha: string, at: Date): Promise<void> {
  const res = await fetch(`${base}/api/deploys`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ repo, sha, environment: "production", deployed_at: at.toISOString() }),
  });
  if (!res.ok) throw new Error(`POST /api/deploys failed: ${res.status} ${await res.text()}`);
}

let event: Record<string, unknown>;
const caseId = arg("--case");
const file = arg("--file");
if (caseId) {
  const c = JSON.parse(readFileSync(path.resolve("eval/cases", `${caseId}.json`), "utf8"));
  event = { ...c.event, release: `${c.repo.split("/")[1]}@${c.deployed_sha}` };
  console.log(`Case ${caseId}: ${c.issue_title}\nRepo ${c.repo} at ${c.deployed_sha.slice(0, 10)} (${c.deployed_sha_source})`);
  const occurred = new Date(c.occurred_at);
  if (c.previous_deploy_sha) {
    await trackDeploy(c.repo, c.previous_deploy_sha, new Date(occurred.getTime() - 2 * 86_400_000));
  }
  await trackDeploy(c.repo, c.deployed_sha, new Date(occurred.getTime() - 3_600_000));
  if (process.env.GITHUB_REPO && process.env.GITHUB_REPO !== c.repo) {
    console.warn(`⚠ GITHUB_REPO is ${process.env.GITHUB_REPO}; set it to ${c.repo} so Buglens reads the right repo.`);
  }
} else if (file) {
  event = JSON.parse(readFileSync(path.resolve(file), "utf8"));
} else {
  console.error("Usage: npm run send-event -- --case <id> | --file event.json [--url http://localhost:3000]");
  process.exit(1);
}

event = {
  ...event,
  event_id: crypto.randomUUID().replace(/-/g, ""),
  issue_id: `local-${Date.now()}`,
  // Keep the case's original time so deploy lookups land on the right releases.
  timestamp: typeof event.timestamp === "number" ? event.timestamp : Date.now() / 1000,
};
const body = JSON.stringify({ action: "triggered", data: { event, triggered_rule: "send-event" } });

const secret = process.env.SENTRY_WEBHOOK_SECRET;
const headers: Record<string, string> = {
  "content-type": "application/json",
  "sentry-hook-resource": "event_alert",
};
let url = `${base}/api/webhooks/sentry`;
if (secret) {
  headers["sentry-hook-signature"] = crypto.createHmac("sha256", secret).update(body).digest("hex");
} else {
  url += `?token=${encodeURIComponent(token)}`;
}

const res = await fetch(url, { method: "POST", headers, body });
const json = (await res.json().catch(() => ({}))) as { status?: string; rca_id?: string; reason?: string };
console.log(`${res.status} ${JSON.stringify(json)}`);
if (json.rca_id) {
  console.log(`Watch it: ${base}/rca/${json.rca_id}`);
}
