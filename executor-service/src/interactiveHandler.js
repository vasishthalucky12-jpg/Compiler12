const { validate: isUuid } = require('uuid');
const { getLanguageConfig } = require('./languages');
const {
  prepareWorkspace,
  cleanupWorkspace,
  createHardenedContainer,
  copyWorkspaceToContainer,
  attachContainerProcess,
  removeContainer,
} = require('./sandboxRunner');

const INTERACTIVE_TIMEOUT_MS = Number(process.env.INTERACTIVE_TIMEOUT_MS) || 60000;
const MAX_CONCURRENT_INTERACTIVE = Number(process.env.MAX_CONCURRENT_INTERACTIVE) || 10;
const MAX_WAIT_QUEUE = Number(process.env.MAX_INTERACTIVE_WAIT_QUEUE) || 50;
const MAX_OUTPUT_BYTES = Number(process.env.MAX_INTERACTIVE_OUTPUT_BYTES) || 256 * 1024;
const MAX_CODE_BYTES = Number(process.env.MAX_CODE_BYTES) || 64 * 1024;

let runningCount = 0;
const waitQueue = [];

function acquireSlot(onQueued) {
  if (runningCount < MAX_CONCURRENT_INTERACTIVE) {
    runningCount++;
    return { ok: true, promise: Promise.resolve(), cancel: () => {} };
  }
  if (waitQueue.length >= MAX_WAIT_QUEUE) {
    return { ok: false, reason: 'Interactive execution queue is full. Please retry shortly.' };
  }
  let settled = false;
  let resolver;
  const entry = {
    resolve: () => {
      if (!settled) {
        settled = true;
        runningCount++;
        resolver();
      }
    },
  };
  const promise = new Promise((r) => {
    resolver = r;
  });
  waitQueue.push(entry);
  if (onQueued) onQueued(waitQueue.length);

  const cancel = () => {
    if (settled) return;
    settled = true;
    const idx = waitQueue.indexOf(entry);
    if (idx !== -1) waitQueue.splice(idx, 1);
  };
  return { ok: true, promise, cancel };
}

function releaseSlot() {
  runningCount = Math.max(0, runningCount - 1);
  while (waitQueue.length > 0 && runningCount < MAX_CONCURRENT_INTERACTIVE) {
    const next = waitQueue.shift();
    if (next) next.resolve();
  }
}

function sendJson(ws, payload) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function attachInteractiveHandler(wss) {
  wss.on('connection', (ws) => {
    let boundSessionId = null;
    let boundOwnerId = null;
    let activeChild = null;
    let activeContainerId = null;
    let activeJobDir = null;
    let timeoutTimer = null;
    let hasSlot = false;
    let cancelWait = null;
    let aborted = false;
    let cleanupPromise = null;

    const cleanup = async () => {
      if (cleanupPromise) return cleanupPromise;
      cleanupPromise = (async () => {
        if (cancelWait) {
          cancelWait();
          cancelWait = null;
        }
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (activeChild) {
          try {
            activeChild.kill('SIGKILL');
          } catch {}
          activeChild = null;
        }
        if (activeContainerId) {
          const cid = activeContainerId;
          activeContainerId = null;
          await removeContainer(cid);
        }
        if (activeJobDir) {
          const dir = activeJobDir;
          activeJobDir = null;
          await cleanupWorkspace(dir);
        }
        if (hasSlot) {
          hasSlot = false;
          releaseSlot();
        }
      })();
      try {
        await cleanupPromise;
      } finally {
        cleanupPromise = null;
      }
    };

    const verifyOwnership = (msg) => {
      if (!boundSessionId || !boundOwnerId) return false;
      return msg.sessionId === boundSessionId && msg.ownerId === boundOwnerId;
    };

    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        sendJson(ws, { type: 'stderr', data: 'Malformed internal JSON message.\n' });
        return;
      }

      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
        return;
      }

      if (msg.type === 'stdin') {
        if (!verifyOwnership(msg)) {
          sendJson(ws, { type: 'stderr', data: 'Session ownership mismatch.\n' });
          return;
        }
        if (typeof msg.data === 'string' && activeChild && activeChild.stdin && !activeChild.stdin.destroyed) {
          activeChild.stdin.write(msg.data.slice(0, 16 * 1024));
        }
        return;
      }

      if (msg.type === 'eof') {
        if (!verifyOwnership(msg)) {
          sendJson(ws, { type: 'stderr', data: 'Session ownership mismatch.\n' });
          return;
        }
        if (activeChild && activeChild.stdin && !activeChild.stdin.destroyed) {
          activeChild.stdin.end();
        }
        return;
      }

      if (msg.type === 'stop') {
        if (!verifyOwnership(msg)) {
          sendJson(ws, { type: 'stderr', data: 'Session ownership mismatch.\n' });
          return;
        }
        aborted = true;
        sendJson(ws, { type: 'stderr', data: '\n[Execution stopped by user]\n' });
        await cleanup();
        sendJson(ws, { type: 'exit', exitCode: 130, executionTimeMs: 0 });
        return;
      }

      if (msg.type === 'run') {
        const { sessionId, ownerId, language, code, initialStdin } = msg;
        if (!sessionId || !isUuid(sessionId) || typeof ownerId !== 'string' || ownerId.length < 16) {
          sendJson(ws, { type: 'stderr', data: 'Invalid session or owner identifier.\n' });
          sendJson(ws, { type: 'exit', exitCode: 1, executionTimeMs: 0 });
          return;
        }

        const cfg = getLanguageConfig(language);
        if (!cfg) {
          sendJson(ws, { type: 'stderr', data: 'Unsupported language.\n' });
          sendJson(ws, { type: 'exit', exitCode: 1, executionTimeMs: 0 });
          return;
        }
        if (typeof code !== 'string' || !code.trim()) {
          sendJson(ws, { type: 'stderr', data: 'Code cannot be empty.\n' });
          sendJson(ws, { type: 'exit', exitCode: 1, executionTimeMs: 0 });
          return;
        }
        if (Buffer.byteLength(code, 'utf8') > MAX_CODE_BYTES) {
          sendJson(ws, { type: 'stderr', data: `Source code exceeds ${MAX_CODE_BYTES / 1024} KB limit.\n` });
          sendJson(ws, { type: 'exit', exitCode: 1, executionTimeMs: 0 });
          return;
        }

        await cleanup();
        aborted = false;
        boundSessionId = sessionId;
        boundOwnerId = ownerId;

        const acceptedAt = Date.now();
        let queuedAt = null;

        const slot = acquireSlot((pos) => {
          if (queuedAt === null) queuedAt = Date.now();
          sendJson(ws, { type: 'status', status: `queued (#${pos})`, ts: queuedAt });
        });
        if (!slot.ok) {
          sendJson(ws, { type: 'stderr', data: `${slot.reason}\n` });
          sendJson(ws, { type: 'exit', exitCode: 1, executionTimeMs: 0 });
          return;
        }
        cancelWait = slot.cancel;
        await slot.promise;
        if (aborted || ws.readyState !== ws.OPEN) {
          cancelWait();
          return;
        }
        hasSlot = true;
        cancelWait = null;

        const startedAt = Date.now();
        activeJobDir = await prepareWorkspace(`int-${sessionId}`, cfg.filename, code);
        sendJson(ws, { type: 'status', status: 'starting', ts: startedAt });

        const created = await createHardenedContainer(cfg.image, cfg.interactiveCmd);
        if (!created.ok) {
          sendJson(ws, { type: 'stderr', data: 'Failed to create sandbox container.\n' });
          await cleanup();
          sendJson(ws, { type: 'exit', exitCode: created.code, executionTimeMs: 0 });
          return;
        }

        activeContainerId = created.containerId;
        if (aborted || ws.readyState !== ws.OPEN) {
          await cleanup();
          return;
        }

        const copied = await copyWorkspaceToContainer(activeJobDir, activeContainerId);
        if (!copied.ok || aborted || ws.readyState !== ws.OPEN) {
          if (!copied.ok && !aborted) {
            sendJson(ws, { type: 'stderr', data: 'Failed to initialize sandbox workspace.\n' });
          }
          await cleanup();
          if (!aborted) {
            sendJson(ws, { type: 'exit', exitCode: copied.code, executionTimeMs: 0 });
          }
          return;
        }

        const executionStartedAt = Date.now();
        const child = attachContainerProcess(activeContainerId);
        activeChild = child;

        sendJson(ws, { type: 'status', status: 'running', ts: executionStartedAt });

        if (typeof initialStdin === 'string' && initialStdin.length > 0) {
          const toWrite = initialStdin.endsWith('\n') ? initialStdin : `${initialStdin}\n`;
          child.stdin.write(toWrite);
        }

        timeoutTimer = setTimeout(async () => {
          const completedAt = Date.now();
          sendJson(ws, {
            type: 'stderr',
            data: `\n[Execution timed out after ${INTERACTIVE_TIMEOUT_MS / 1000}s]\n`,
          });
          await cleanup();
          sendJson(ws, {
            type: 'exit',
            exitCode: 124,
            executionTimeMs: completedAt - executionStartedAt,
            timings: { acceptedAt, queuedAt, startedAt, executionStartedAt, completedAt },
          });
        }, INTERACTIVE_TIMEOUT_MS);

        let totalBytes = 0;
        let outputExceeded = false;

        const handleOutput = async (streamType, chunk) => {
          if (outputExceeded) return;
          const text = chunk.toString('utf8');
          totalBytes += Buffer.byteLength(text, 'utf8');
          if (totalBytes > MAX_OUTPUT_BYTES) {
            outputExceeded = true;
            const completedAt = Date.now();
            sendJson(ws, {
              type: 'stderr',
              data: `\n[Output limit (${MAX_OUTPUT_BYTES / 1024} KB) exceeded — terminating]\n`,
            });
            await cleanup();
            sendJson(ws, {
              type: 'exit',
              exitCode: 137,
              executionTimeMs: completedAt - executionStartedAt,
              timings: { acceptedAt, queuedAt, startedAt, executionStartedAt, completedAt },
            });
            return;
          }
          sendJson(ws, { type: streamType, data: text });
        };

        child.stdout.on('data', (chunk) => handleOutput('stdout', chunk));
        child.stderr.on('data', (chunk) => handleOutput('stderr', chunk));

        child.on('close', async (code) => {
          const completedAt = Date.now();
          const elapsed = completedAt - executionStartedAt;
          const wasActive = activeChild === child;
          await cleanup();
          if (wasActive) {
            sendJson(ws, {
              type: 'exit',
              exitCode: code ?? 0,
              executionTimeMs: elapsed,
              timings: { acceptedAt, queuedAt, startedAt, executionStartedAt, completedAt },
            });
          }
        });
      }
    });

    ws.on('close', () => {
      aborted = true;
      cleanup().catch(() => {});
    });
  });
}

module.exports = { attachInteractiveHandler };
