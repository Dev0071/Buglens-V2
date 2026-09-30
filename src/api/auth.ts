import crypto from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { config } from "../utils/config.js";

export function tokenMatches(given: string | undefined): boolean {
  if (!given) return false;
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(config.BUGLENS_ADMIN_TOKEN).digest();
  return crypto.timingSafeEqual(a, b);
}

/** preHandler: require `Authorization: Bearer <BUGLENS_ADMIN_TOKEN>`. */
export async function requireToken(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const header = request.headers.authorization;
  const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : undefined;
  if (!tokenMatches(token)) {
    await reply.status(401).send({ error: "Unauthorized" });
  }
}
