const { Worker } = require('bullmq');
const IORedis = require('ioredis');
const { executeCode } = require('./executor');

const REDIS_HOST = process.env.REDIS_HOST || '127.0.0.1';
const REDIS_PORT = Number(process.env.REDIS_PORT) || 6379;
const REDIS_PASSWORD = process.env.REDIS_PASSWORD || undefined;
const QUEUE_NAME = 'code-execution';

const connection = new IORedis({
  host: REDIS_HOST,
  port: REDIS_PORT,
  password: REDIS_PASSWORD,
  maxRetriesPerRequest: null,
});

const worker = new Worker(
  QUEUE_NAME,
  async (job) => {
    const startedAt = Date.now();
    const { jobId, acceptedAt, language, code, stdin } = job.data;
    console.log(`[Worker] Processing job ${jobId} (${language})`);
    const result = await executeCode({ jobId, language, code, stdin });
    const timings = {
      acceptedAt: typeof acceptedAt === 'number' ? acceptedAt : null,
      startedAt,
      executionStartedAt: typeof result.executionStartedAt === 'number' ? result.executionStartedAt : null,
      completedAt: typeof result.completedAt === 'number' ? result.completedAt : null,
    };
    console.log(`[Worker] Finished job ${jobId} in ${result.executionTimeMs}ms (exit=${result.exitCode})`);
    return { ...result, timings };
  },
  {
    connection,
    concurrency: Number(process.env.WORKER_CONCURRENCY) || 2,
  }
);

worker.on('failed', (job, err) => {
  console.error(`[Worker] Job ${job?.id} failed:`, err.message);
});

console.log(`RCE Worker listening on queue "${QUEUE_NAME}" (Redis ${REDIS_HOST}:${REDIS_PORT})`);
