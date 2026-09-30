import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { query } from "../../db/client.js";
import { config } from "../../utils/config.js";
import { tokenMatches } from "../auth.js";
import { enqueueRca } from "../../rca/queue.js";
import {
  extractIncomingError,
  hasStackTrace,
  isDevEnvironment,
  verifySentrySignature,
} from "../../rca/sentry-payload.js";

type RequestWithRaw = FastifyRequest & { rawBody?: Buffer };

export const webhooksRoutes: FastifyPluginAsync = async (server) => {
  /**
   * POST /api/webhooks/sentry
   *
   * Point a Sentry internal integration (alert rule action or error webhook)
   * here and set SENTRY_WEBHOOK_SECRET to its client secret. Without a
   * secret, the URL must carry ?token=<BUGLENS_ADMIN_TOKEN>.
   */
  server.post("/webhooks/sentry", async (request, reply) => {
    const raw = (request as RequestWithRaw).rawBody ?? Buffer.from("");
    if (config.SENTRY_WEBHOOK_SECRET) {
      const signature = request.headers["sentry-hook-signature"] as string | undefined;
      if (!verifySentrySignature(raw, signature, config.SENTRY_WEBHOOK_SECRET)) {
        return reply.status(401).send({ error: "Invalid signature" });
      }
    } else {
      const { token } = request.query as { token?: string };
      if (!tokenMatches(token)) {
        return reply.status(401).send({ error: "Unauthorized" });
      }
    }

    // Sentry sends installation/uninstall and other resource events too.
    const resource = request.headers["sentry-hook-resource"];
    if (resource && resource !== "event_alert" && resource !== "error") {
      return reply.send({ status: "ignored", reason: `resource ${String(resource)}` });
    }

    const incoming = extractIncomingError(request.body);
    if (!incoming) {
      return reply.status(400).send({ error: "No Sentry event found in payload" });
    }
    const { event } = incoming;
    if (isDevEnvironment(event.environment) && !config.ALLOW_DEV_ERRORS) {
      return reply.send({ status: "ignored", reason: "development environment" });
    }
    if (!hasStackTrace(event)) {
      return reply.send({ status: "ignored", reason: "no stack trace" });
    }

    const recent = await query<{ id: string }>(
      `SELECT r.id FROM rcas r JOIN events e ON e.id = r.event_id
        WHERE e.signature = $1 AND r.status <> 'failed'
          AND r.created_at > now() - make_interval(hours => $2::int)
        LIMIT 1`,
      [incoming.signature, config.BUGLENS_ISSUE_COOLDOWN_HOURS]
    );
    if (recent.rows[0]) {
      return reply.send({ status: "duplicate", rca_id: recent.rows[0].id });
    }

    const lastHour = await query<{ n: string }>(
      `SELECT count(*) AS n FROM rcas WHERE created_at > now() - interval '1 hour'`
    );
    if (Number(lastHour.rows[0].n) >= config.BUGLENS_MAX_RCAS_PER_HOUR) {
      request.log.warn("Hourly RCA limit reached; skipping");
      return reply.send({ status: "ignored", reason: "hourly RCA limit reached" });
    }

    const inserted = await query<{ id: string }>(
      `INSERT INTO events (sentry_event_id, signature, project, title, level,
                           environment, release, occurred_at, payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (sentry_event_id) DO NOTHING
       RETURNING id`,
      [
        incoming.sentryEventId,
        incoming.signature,
        incoming.project,
        incoming.title,
        event.level ?? null,
        event.environment ?? null,
        event.release ?? null,
        incoming.occurredAt,
        JSON.stringify(event),
      ]
    );
    if (!inserted.rows[0]) {
      return reply.send({ status: "duplicate" });
    }

    const rca = await query<{ id: string }>(
      `INSERT INTO rcas (event_id) VALUES ($1) RETURNING id`,
      [inserted.rows[0].id]
    );
    await enqueueRca(rca.rows[0].id);

    return reply.status(202).send({ status: "queued", rca_id: rca.rows[0].id });
  });
};
