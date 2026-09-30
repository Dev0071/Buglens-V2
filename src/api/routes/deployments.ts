import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { query } from "../../db/client.js";
import { requireToken } from "../auth.js";

const trackDeploySchema = z.object({
  repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Must be owner/repo"),
  sha: z.string().regex(/^[0-9a-f]{7,40}$/i, "Must be a git SHA"),
  environment: z.string().min(1).max(64).default("production"),
  deployed_at: z.string().datetime().optional(),
});

export const deploymentRoutes: FastifyPluginAsync = async (server) => {
  server.addHook("preHandler", requireToken);

  /**
   * POST /api/deploys — call from CI after each deploy:
   *
   *   curl -X POST "$BUGLENS_URL/api/deploys" \
   *     -H "Authorization: Bearer $BUGLENS_ADMIN_TOKEN" \
   *     -H "Content-Type: application/json" \
   *     -d '{"repo":"owner/repo","sha":"'"$GITHUB_SHA"'","environment":"production"}'
   *
   * With deploy history, suspects come from exactly the commits that shipped
   * in the deploy that broke; without it, from the two weeks before the error.
   */
  server.post("/deploys", async (request, reply) => {
    const parsed = trackDeploySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten().fieldErrors });
    }
    const d = parsed.data;
    const result = await query<{ id: string }>(
      `INSERT INTO deployments (repo, sha, environment, deployed_at)
       VALUES ($1, $2, $3, COALESCE($4::timestamptz, now()))
       RETURNING id`,
      [d.repo, d.sha.toLowerCase(), d.environment, d.deployed_at ?? null]
    );
    return reply.status(201).send({ id: result.rows[0].id });
  });

  /** GET /api/deploys — recent deploys, newest first. */
  server.get("/deploys", async () => {
    const result = await query(
      `SELECT id, repo, sha, environment, deployed_at
         FROM deployments ORDER BY deployed_at DESC LIMIT 50`
    );
    return { deploys: result.rows };
  });
};
