import type { FastifyPluginAsync } from "fastify";
import { pool } from "../../db/client.js";
import { getRedisClient } from "../../db/redis.js";

export const healthRoutes: FastifyPluginAsync = async (server) => {
  server.get("/health", async (_request, reply) => {
    const checks = await Promise.allSettled([
      pool.query("SELECT 1"),
      getRedisClient().ping(),
    ]);
    const [db, redis] = checks.map((c) => c.status === "fulfilled");
    return reply
      .status(db && redis ? 200 : 503)
      .send({ status: db && redis ? "ok" : "degraded", db, redis });
  });
};
