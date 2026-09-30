import Fastify from "fastify";
import type { FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import { existsSync } from "node:fs";
import path from "node:path";
import { logger } from "../utils/logger.js";
import { webhooksRoutes } from "./routes/webhooks.js";
import { healthRoutes } from "./routes/health.js";
import { rcaRoutes } from "./routes/rca.js";
import { deploymentRoutes } from "./routes/deployments.js";

const server = Fastify({
  logger,
  requestIdHeader: "x-request-id",
  bodyLimit: 5 * 1024 * 1024,
});

// Keep the raw body: the Sentry webhook signature is an HMAC over the bytes.
server.removeContentTypeParser("application/json");
server.addContentTypeParser(
  "application/json",
  { parseAs: "buffer" },
  (request, body, done) => {
    const buffer = body as Buffer;
    (request as FastifyRequest & { rawBody?: Buffer }).rawBody = buffer;
    if (buffer.length === 0) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(buffer.toString("utf-8")));
    } catch (error) {
      (error as Error & { statusCode?: number }).statusCode = 400;
      done(error as Error);
    }
  }
);

server.addHook("onSend", async (_request, reply) => {
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("X-Frame-Options", "DENY");
  reply.header("Referrer-Policy", "no-referrer");
});

await server.register(healthRoutes, { prefix: "/api" });
await server.register(webhooksRoutes, { prefix: "/api" });
await server.register(rcaRoutes, { prefix: "/api" });
await server.register(deploymentRoutes, { prefix: "/api" });

// Serve the built web UI (web/dist) with SPA fallback.
const webDist = path.resolve("web/dist");
if (existsSync(webDist)) {
  await server.register(fastifyStatic, { root: webDist, wildcard: false });
  server.setNotFoundHandler((request, reply) => {
    if (request.method === "GET" && !request.url.startsWith("/api/")) {
      return reply.sendFile("index.html");
    }
    return reply.status(404).send({ error: "Not found" });
  });
}

server.setErrorHandler((error, request, reply) => {
  const status = error.statusCode && error.statusCode < 500 ? error.statusCode : 500;
  if (status >= 500) request.log.error(error);
  return reply.status(status).send({
    error: status >= 500 ? "Internal Server Error" : error.message,
  });
});

export { server };
