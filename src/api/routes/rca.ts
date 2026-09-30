import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { query } from "../../db/client.js";
import { requireToken } from "../auth.js";
import { enqueueRca } from "../../rca/queue.js";

const idParams = z.object({ id: z.string().uuid() });

export const rcaRoutes: FastifyPluginAsync = async (server) => {
  server.addHook("preHandler", requireToken);

  /** GET /api/rcas — most recent investigations. */
  server.get("/rcas", async (request) => {
    const { limit } = z
      .object({ limit: z.coerce.number().int().min(1).max(200).default(50) })
      .parse(request.query);
    const result = await query(
      `SELECT r.id, r.status, r.confidence, r.created_at, r.completed_at,
              r.suspect_commit, r.error, r.reused_from IS NOT NULL AS reused,
              e.title, e.environment, e.release, e.occurred_at,
              (SELECT verdict FROM feedback f WHERE f.rca_id = r.id
                ORDER BY created_at DESC LIMIT 1) AS verdict
         FROM rcas r JOIN events e ON e.id = r.event_id
        ORDER BY r.created_at DESC
        LIMIT $1`,
      [limit]
    );
    return { rcas: result.rows };
  });

  /** GET /api/rcas/:id — full investigation. */
  server.get("/rcas/:id", async (request, reply) => {
    const parsed = idParams.safeParse(request.params);
    if (!parsed.success) return reply.status(400).send({ error: "Invalid id" });

    const result = await query(
      `SELECT r.*, e.title, e.level, e.environment, e.release, e.occurred_at,
              e.sentry_event_id, e.project,
              (SELECT verdict FROM feedback f WHERE f.rca_id = r.id
                ORDER BY created_at DESC LIMIT 1) AS verdict
         FROM rcas r JOIN events e ON e.id = r.event_id
        WHERE r.id = $1`,
      [parsed.data.id]
    );
    if (!result.rows[0]) return reply.status(404).send({ error: "Not found" });
    return result.rows[0];
  });

  /** POST /api/rcas/:id/feedback — 👍/👎 with an optional note. */
  server.post("/rcas/:id/feedback", async (request, reply) => {
    const parsed = idParams.safeParse(request.params);
    const body = z
      .object({ verdict: z.enum(["up", "down"]), note: z.string().max(2000).optional() })
      .safeParse(request.body);
    if (!parsed.success || !body.success) {
      return reply.status(400).send({ error: "Expected {verdict: 'up'|'down', note?}" });
    }
    const exists = await query(`SELECT 1 FROM rcas WHERE id = $1`, [parsed.data.id]);
    if (!exists.rows[0]) return reply.status(404).send({ error: "Not found" });

    await query(`INSERT INTO feedback (rca_id, verdict, note) VALUES ($1, $2, $3)`, [
      parsed.data.id,
      body.data.verdict,
      body.data.note ?? null,
    ]);
    return reply.status(201).send({ ok: true });
  });

  /** POST /api/rcas/:id/rerun — investigate again (e.g. after a failure). */
  server.post("/rcas/:id/rerun", async (request, reply) => {
    const parsed = idParams.safeParse(request.params);
    if (!parsed.success) return reply.status(400).send({ error: "Invalid id" });

    const result = await query(
      `UPDATE rcas SET status = 'queued', error = NULL, cache_key = NULL,
              reused_from = NULL, completed_at = NULL
        WHERE id = $1 AND status IN ('done', 'failed')
        RETURNING id`,
      [parsed.data.id]
    );
    if (!result.rows[0]) {
      return reply.status(409).send({ error: "RCA not found or still running" });
    }
    await enqueueRca(parsed.data.id);
    return reply.status(202).send({ status: "queued" });
  });
};
