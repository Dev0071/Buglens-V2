// Buglens: API server, RCA worker and web UI in one process.
import { server } from "./api/app.js";
import { pool } from "./db/client.js";
import { startRcaWorker } from "./rca/queue.js";
import { config } from "./utils/config.js";
import { logger } from "./utils/logger.js";

async function start() {
  await pool.query("SELECT 1");

  if (!config.ANTHROPIC_API_KEY) {
    logger.warn("ANTHROPIC_API_KEY is not set — errors will be received but not investigated");
  }
  if (!config.GITHUB_REPO && Object.keys(config.REPO_MAP).length === 0) {
    logger.warn("No repository configured — set GITHUB_REPO or REPO_MAP");
  }
  if (!config.SLACK_WEBHOOK_URL) {
    logger.info("SLACK_WEBHOOK_URL not set — results only appear in the web UI");
  }

  const worker = startRcaWorker();
  await server.listen({ port: config.PORT, host: "0.0.0.0" });
  logger.info(`Buglens listening on ${config.PUBLIC_URL} (port ${config.PORT})`);

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, async () => {
      logger.info(`Received ${signal}, shutting down`);
      await Promise.allSettled([server.close(), worker.close()]);
      await pool.end();
      process.exit(0);
    });
  }
}

start().catch((error) => {
  logger.error(error, "Failed to start");
  process.exit(1);
});
