import { Queue, Worker } from "bullmq";
import { resolveRedisConnection } from "../db/redis-connection.js";
import { query } from "../db/client.js";
import { logger } from "../utils/logger.js";
import { runRca } from "./run-rca.js";

const QUEUE_NAME = "rca";

let queue: Queue | null = null;

function getQueue(): Queue {
  if (!queue) {
    queue = new Queue(QUEUE_NAME, { connection: resolveRedisConnection() });
  }
  return queue;
}

export async function enqueueRca(rcaId: string): Promise<void> {
  await getQueue().add(
    "investigate",
    { rcaId },
    {
      jobId: `${rcaId}-${Date.now()}`,
      attempts: 2,
      backoff: { type: "exponential", delay: 30_000 },
      removeOnComplete: 500,
      removeOnFail: 500,
    }
  );
}

export function startRcaWorker(concurrency = 2): Worker {
  const worker = new Worker<{ rcaId: string }>(
    QUEUE_NAME,
    async (job) => runRca(job.data.rcaId),
    { connection: resolveRedisConnection(), concurrency }
  );

  worker.on("failed", async (job, err) => {
    logger.error({ err, rcaId: job?.data.rcaId }, "RCA job failed");
    // After the last attempt, make sure the row doesn't stay "running".
    if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) {
      await query(
        `UPDATE rcas SET status = 'failed', error = $2, completed_at = now()
          WHERE id = $1 AND status <> 'done'`,
        [job.data.rcaId, err.message.slice(0, 1000)]
      ).catch(() => undefined);
    }
  });

  return worker;
}
