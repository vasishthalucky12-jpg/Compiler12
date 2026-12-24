const http = require('http');
const express = require('express');
const cors = require('cors');
const { WebSocketServer } = require('ws');
const { Queue } = require('bullmq');
const IORedis = require('ioredis');
const { v4: uuidv4, validate: isUuid } = require('uuid');
const { attachTerminalHandler } = require('./interactive');
const { createAuthMiddleware } = require('./auth');
const { explainErrors } = require('./codesense');
const {
  initRateLimiter,
  getClientKey,
  checkRateAndQuota,
  issueBatchSession,
  resolveBatchOwner,
  timingSafeMatch,
  SESSION_TTL_MS,
} = require('./security');

const PORT = Number(process.env.PORT) || 5000;
const REDIS_HOST = process.env.REDIS_HOST || '127.0.0.1';
const REDIS_PORT = Number(process.env.REDIS_PORT) || 6379;
const REDIS_PASSWORD = process.env.REDIS_PASSWORD || undefined;
const QUEUE_NAME = 'code-execution';

const rawOrigins = process.env.WS_ALLOWED_ORIGINS || process.env.CORS_ORIGIN || 'http://localhost:5173';
const ALLOWED_ORIGINS = new Set(
  rawOrigins
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean)
);
if (ALLOWED_ORIGINS.size === 0 || ALLOWED_ORIGINS.has('*')) {
  console.error('FATAL: CORS_ORIGIN / WS_ALLOWED_ORIGINS must be an explicit allowlist without wildcards (*).');
  process.exit(1);
}

function parseTrustProxy(value) {
  if (!value || value === 'false') return false;
  if (value === 'true') {
    console.error('FATAL: TRUST_PROXY=true is disallowed; specify explicit proxy IPs/CIDRs or a hop count.');
    process.exit(1);
  }
  if (/^\d+$/.test(value.trim())) return Number(value.trim());
  return value.split(',').map((s) => s.trim()).filter(Boolean);
}
const TRUST_PROXY = parseTrustProxy(process.env.TRUST_PROXY);

const MAX_CODE_BYTES = Number(process.env.MAX_CODE_BYTES) || 64 * 1024;
const MAX_STDIN_BYTES = Number(process.env.MAX_STDIN_BYTES) || 64 * 1024;
const MAX_QUEUED_JOBS = Number(process.env.MAX_QUEUED_JOBS) || 100;

const SUPPORTED_LANGUAGES = [
  { id: 'python', name: 'Python 3', extension: 'py', filename: 'main.py' },
  { id: 'c', name: 'C (gcc)', extension: 'c', filename: 'main.c' },
  { id: 'java', name: 'Java (JDK 14/21)', extension: 'java', filename: 'Main.java' },
  { id: 'cpp', name: 'C++ (g++)', extension: 'cpp', filename: 'main.cpp' },
  { id: 'javascript', name: 'JavaScript (Node.js)', extension: 'js', filename: 'main.js' },
];

const connection = new IORedis({
  host: REDIS_HOST,
  port: REDIS_PORT,
  password: REDIS_PASSWORD,
  maxRetriesPerRequest: null,
});

initRateLimiter(connection);

const executionQueue = new Queue(QUEUE_NAME, { connection });

let auth;
try {
  auth = createAuthMiddleware();
} catch (err) {
  console.error('FATAL:', err.message);
  process.exit(1);
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', TRUST_PROXY);
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  next();
});
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || ALLOWED_ORIGINS.has(origin)) return callback(null, true);
      return callback(new Error('Origin not allowed by CORS'));
    },
    credentials: true,
  })
);
app.use(express.json({ limit: '128kb' }));

app.use((err, _req, res, next) => {
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request payload too large (max 128 KB).' });
  }
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'Malformed JSON body.' });
  }
  return next(err);
});

app.get('/health', async (_req, res) => {
  try {
    await connection.ping();
    res.json({ status: 'ok', redis: 'connected' });
  } catch {
    res.status(503).json({ status: 'error', redis: 'disconnected' });
  }
});

app.get('/api/languages', (_req, res) => {
  res.json({ languages: SUPPORTED_LANGUAGES });
});

app.post('/api/execute', auth.authenticateRequest, async (req, res) => {
  const clientKey = getClientKey(req);
  const limit = await checkRateAndQuota(clientKey);
  if (!limit.allowed) {
    if (limit.retryAfterSec) res.setHeader('Retry-After', String(limit.retryAfterSec));
    return res.status(limit.status).json({ error: limit.reason, retryAfterSec: limit.retryAfterSec });
  }

  const { language, code, stdin = '' } = req.body || {};

  if (!language || typeof language !== 'string') {
    return res.status(400).json({ error: 'Missing or invalid "language".' });
  }
  if (!SUPPORTED_LANGUAGES.some((l) => l.id === language)) {
    return res.status(400).json({
      error: `Unsupported language "${language}". Supported: ${SUPPORTED_LANGUAGES.map((l) => l.id).join(', ')}`,
    });
  }
  if (typeof code !== 'string' || code.trim().length === 0) {
    return res.status(400).json({ error: 'Missing or empty "code".' });
  }
  if (Buffer.byteLength(code, 'utf8') > MAX_CODE_BYTES) {
    return res.status(413).json({ error: `Source code exceeds ${MAX_CODE_BYTES / 1024} KB limit.` });
  }
  if (typeof stdin !== 'string') {
    return res.status(400).json({ error: 'Invalid "stdin": must be a string.' });
  }
  if (Buffer.byteLength(stdin, 'utf8') > MAX_STDIN_BYTES) {
    return res.status(413).json({ error: `Standard input exceeds ${MAX_STDIN_BYTES / 1024} KB limit.` });
  }

  try {
    const waitingCount = await executionQueue.getWaitingCount();
    if (waitingCount >= MAX_QUEUED_JOBS) {
      return res.status(503).json({ error: 'Execution queue is full. Please retry shortly.' });
    }

    // Server-controlled owner identity (ignores any browser-supplied ownerId)
    let session = resolveBatchOwner(req);
    let issuedToken = null;
    if (!session) {
      const issued = issueBatchSession();
      session = { ownerId: issued.ownerId, token: issued.token };
      issuedToken = issued.token;
      const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
      const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
      res.setHeader(
        'Set-Cookie',
        `rce_sid=${encodeURIComponent(issued.token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}${isHttps ? '; Secure' : ''}`
      );
    }

    const acceptedAt = Date.now();
    const jobId = uuidv4();
    await executionQueue.add(
      'run-code',
      {
        jobId,
        ownerId: session.ownerId,
        acceptedAt,
        language,
        code,
        stdin,
      },
      {
        jobId,
        attempts: 1,
        removeOnComplete: { age: 3600, count: 500 },
        removeOnFail: { age: 3600, count: 500 },
      }
    );

    const responseBody = { jobId, status: 'queued', acceptedAt };
    if (issuedToken) {
      responseBody.sessionToken = issuedToken;
    }
    return res.status(202).json(responseBody);
  } catch (err) {
    console.error('Failed to enqueue job:', err.message);
    return res.status(500).json({ error: 'Failed to enqueue execution job.' });
  }
});

app.get('/api/status/:jobId', auth.authenticateRequest, async (req, res) => {
  const { jobId } = req.params;
  if (!isUuid(jobId)) {
    return res.status(400).json({ error: 'Invalid jobId format.' });
  }

  const caller = resolveBatchOwner(req);
  if (!caller) {
    return res.status(403).json({ error: 'Valid session identity required to access job status.' });
  }

  try {
    const job = await executionQueue.getJob(jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found.' });
    }

    const jobOwner = job.data && job.data.ownerId;
    if (!jobOwner || !timingSafeMatch(caller.ownerId, jobOwner)) {
      return res.status(403).json({ error: 'Forbidden: job belongs to another session.' });
    }

    const state = await job.getState();
    if (state === 'completed') {
      const freshJob = job.returnvalue == null ? await executionQueue.getJob(jobId) : job;
      const ret = freshJob ? freshJob.returnvalue : job.returnvalue;
      const codeSense = ret
        ? explainErrors({
            language: job.data && job.data.language,
            code: job.data && job.data.code,
            stderr: ret.stderr || '',
            stdout: ret.stdout || '',
            exitCode: typeof ret.exitCode === 'number' ? ret.exitCode : 0,
            mode: req.query.explainMode || 'beginner',
          })
        : null;
      return res.json({
        jobId,
        status: 'completed',
        result: ret,
        timings: ret && ret.timings ? ret.timings : null,
        codeSense,
      });
    }
    if (state === 'failed') {
      return res.json({
        jobId,
        status: 'failed',
        error: 'Execution failed.',
      });
    }

    return res.json({
      jobId,
      status: state,
    });
  } catch (err) {
    console.error('Failed to get job status:', err.message);
    return res.status(500).json({ error: 'Failed to fetch job status.' });
  }
});

app.post('/api/explain', auth.authenticateRequest, (req, res) => {
  const { language, code = '', stderr = '', stdout = '', exitCode = 0, mode = 'beginner' } = req.body || {};
  if (!language || !SUPPORTED_LANGUAGES.some((l) => l.id === language)) {
    return res.status(400).json({ error: 'Unsupported or missing "language".' });
  }
  const explanation = explainErrors({
    language,
    code: typeof code === 'string' ? code : '',
    stderr: typeof stderr === 'string' ? stderr : '',
    stdout: typeof stdout === 'string' ? stdout : '',
    exitCode: typeof exitCode === 'number' ? exitCode : 0,
    mode,
  });
  return res.json(explanation);
});

const httpServer = http.createServer(app);
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 128 * 1024,
});

httpServer.on('upgrade', (req, socket, head) => {
  const urlPath = (req.url || '').split('?')[0];
  if (urlPath !== '/ws/terminal') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  const origin = req.headers.origin;
  if (!origin || !ALLOWED_ORIGINS.has(origin)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

attachTerminalHandler(wss);

httpServer.listen(PORT, () => {
  console.log(`RCE Server listening on port ${PORT} (REST + WebSocket /ws/terminal, Docker-free)`);
});
