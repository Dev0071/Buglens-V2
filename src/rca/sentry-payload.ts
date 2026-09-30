/**
 * Normalize the shapes Sentry uses to deliver an error to a webhook:
 *
 *   - Internal integration, alert rule action:  { action, data: { event, triggered_rule } }
 *   - Internal integration, "error" resource:    { action, data: { error } }  (Business plan)
 *   - Legacy WebHooks plugin:                    { project_slug, event, ... }
 *   - A raw event payload (tests / manual replay)
 */

import crypto from "node:crypto";
import { sentryEventSchema, type SentryEventPayload } from "../types/sentry.js";
import { errorTitle } from "./briefing.js";
import { primaryException } from "./frames.js";

export interface IncomingError {
  event: SentryEventPayload;
  sentryEventId: string;
  signature: string;
  project: string | null;
  title: string;
  occurredAt: Date;
}

type Json = Record<string, unknown>;

function asObject(v: unknown): Json | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null;
}

export function extractIncomingError(body: unknown): IncomingError | null {
  const root = asObject(body);
  if (!root) return null;
  const data = asObject(root.data);
  const candidate = data?.event ?? data?.error ?? root.event ?? root;

  const parsed = sentryEventSchema.safeParse(candidate);
  if (!parsed.success) return null;
  const event = parsed.data;
  const raw = candidate as Json;

  const project =
    (typeof root.project_slug === "string" && root.project_slug) ||
    (raw.project !== undefined && raw.project !== null ? String(raw.project) : null);

  const exc = primaryException(event);
  const issueId = raw.issue_id ?? raw.group_id;
  const signature =
    issueId !== undefined && issueId !== null
      ? `issue:${String(issueId)}`
      : event.fingerprint && !event.fingerprint.includes("{{ default }}")
        ? `fp:${event.fingerprint.join(":")}`
        : `hash:${crypto
            .createHash("sha1")
            .update(`${exc?.type ?? ""}\0${exc?.value ?? event.message ?? ""}`)
            .digest("hex")}`;

  const ts = event.timestamp;
  const occurredAt = new Date(typeof ts === "number" ? ts * 1000 : ts);

  return {
    event,
    sentryEventId: event.event_id,
    signature: signature.slice(0, 500),
    project,
    title: errorTitle(event),
    occurredAt: Number.isNaN(occurredAt.getTime()) ? new Date() : occurredAt,
  };
}

const DEV_ENVIRONMENTS = new Set(["local", "localhost", "development", "dev", "test", "testing"]);

export function isDevEnvironment(env: string | undefined): boolean {
  return !!env && DEV_ENVIRONMENTS.has(env.toLowerCase().trim());
}

export function hasStackTrace(event: SentryEventPayload): boolean {
  return (primaryException(event)?.stacktrace?.frames?.length ?? 0) > 0;
}

/** Sentry-Hook-Signature: hex HMAC-SHA256 of the raw body with the client secret. */
export function verifySentrySignature(
  rawBody: Buffer,
  header: string | undefined,
  secret: string
): boolean {
  if (!header) return false;
  const given = header.replace(/^sha256=/i, "").trim();
  if (!/^[0-9a-f]+$/i.test(given)) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest();
  const actual = Buffer.from(given, "hex");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
