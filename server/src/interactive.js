const crypto = require('crypto');
const WebSocket = require('ws');
const { getClientKey, checkRateAndQuota } = require('./security');

const EXECUTOR_WS_URL = process.env.EXECUTOR_WS_URL || 'ws://127.0.0.1:6000/internal/terminal';
const EXECUTOR_AUTH_TOKEN = process.env.EXECUTOR_AUTH_TOKEN;
const MAX_WS_CONNECTIONS = Number(process.env.MAX_WS_CONNECTIONS) || 100;
const MAX_CODE_BYTES = Number(process.env.MAX_CODE_BYTES) || 64 * 1024;
const MAX_WS_BUFFERED_BYTES = Number(process.env.MAX_WS_BUFFERED_BYTES) || 512 * 1024;
const ALLOWED_LANGUAGES = new Set(['python', 'c', 'java', 'cpp', 'javascript']);

if (!EXECUTOR_AUTH_TOKEN || Buffer.byteLength(EXECUTOR_AUTH_TOKEN, 'utf8') < 32) {
  console.error('FATAL: EXECUTOR_AUTH_TOKEN must be set and at least 32 bytes long.');
  process.exit(1);
}

function sendJson(ws, payload) {
  if (ws.readyState === ws.OPEN) {
    if (ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
      ws.close(1008, 'Slow consumer');
      return false;
    }
    ws.send(JSON.stringify(payload));
    return true;
  }
  return false;
}

function attachTerminalHandler(wss) {
  wss.on('connection', (clientWs, req) => {
    if (wss.clients.size > MAX_WS_CONNECTIONS) {
      sendJson(clientWs, { type: 'stderr', data: 'Server connection limit reached. Please retry shortly.\n' });
      clientWs.close(1013, 'Server busy');
      return;
    }

    const clientKey = getClientKey(req || { headers: {}, socket: {} });
    const ownerId = crypto.randomBytes(16).toString('hex');
    let activeSessionId = null;
    let execWs = null;

    const closeExecSocket = () => {
      activeSessionId = null;
      if (execWs) {
        try {
          execWs.close();
        } catch {}
        execWs = null;
      }
    };

    const forwardToExec = (payload) => {
      if (!execWs || execWs.readyState !== WebSocket.OPEN) return;
      if (execWs.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
        sendJson(clientWs, { type: 'stderr', data: 'Upstream execution buffer exceeded.\n' });
        closeExecSocket();
        return;
      }
      execWs.send(JSON.stringify(payload));
    };

    clientWs.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        sendJson(clientWs, { type: 'stderr', data: 'Malformed JSON message.\n' });
        return;
      }

      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
        sendJson(clientWs, { type: 'stderr', data: 'Invalid WebSocket message format.\n' });
        return;
      }

      if (msg.type === 'stdin') {
        if (activeSessionId && typeof msg.data === 'string') {
          forwardToExec({
            type: 'stdin',
            sessionId: activeSessionId,
            ownerId,
            data: msg.data.slice(0, 16 * 1024),
          });
        }
        return;
      }

      if (msg.type === 'eof') {
        if (activeSessionId) {
          forwardToExec({ type: 'eof', sessionId: activeSessionId, ownerId });
        }
        return;
      }

      if (msg.type === 'stop') {
        if (activeSessionId) {
          forwardToExec({ type: 'stop', sessionId: activeSessionId, ownerId });
        }
        return;
      }

      if (msg.type === 'run') {
        const limit = await checkRateAndQuota(clientKey);
        if (!limit.allowed) {
          sendJson(clientWs, { type: 'stderr', data: `${limit.reason}\n` });
          sendJson(clientWs, { type: 'exit', exitCode: limit.status || 429, executionTimeMs: 0 });
          return;
        }

        const { language, code, initialStdin } = msg;
        if (typeof language !== 'string' || !ALLOWED_LANGUAGES.has(language)) {
          sendJson(clientWs, { type: 'stderr', data: 'Unsupported language.\n' });
          sendJson(clientWs, { type: 'exit', exitCode: 1, executionTimeMs: 0 });
          return;
        }
        if (typeof code !== 'string' || !code.trim()) {
          sendJson(clientWs, { type: 'stderr', data: 'Code cannot be empty.\n' });
          sendJson(clientWs, { type: 'exit', exitCode: 1, executionTimeMs: 0 });
          return;
        }
        if (Buffer.byteLength(code, 'utf8') > MAX_CODE_BYTES) {
          sendJson(clientWs, { type: 'stderr', data: `Source code exceeds ${MAX_CODE_BYTES / 1024} KB limit.\n` });
          sendJson(clientWs, { type: 'exit', exitCode: 1, executionTimeMs: 0 });
          return;
        }

        closeExecSocket();
        const sessionId = crypto.randomUUID();
        activeSessionId = sessionId;

        const upstream = new WebSocket(EXECUTOR_WS_URL, {
          headers: { 'x-executor-token': EXECUTOR_AUTH_TOKEN },
        });
        execWs = upstream;

        upstream.on('open', () => {
          if (clientWs.readyState !== clientWs.OPEN || execWs !== upstream) {
            upstream.close();
            return;
          }
          upstream.send(
            JSON.stringify({
              type: 'run',
              sessionId,
              ownerId,
              language,
              code,
              initialStdin: typeof initialStdin === 'string' ? initialStdin : undefined,
            })
          );
        });

        upstream.on('message', (data) => {
          if (clientWs.readyState !== clientWs.OPEN) {
            closeExecSocket();
            return;
          }
          if (clientWs.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
            console.warn(`[WS Gateway] Closing slow consumer (bufferedAmount=${clientWs.bufferedAmount})`);
            try {
              clientWs.close(1008, 'Slow consumer: backpressure limit exceeded');
            } catch {}
            closeExecSocket();
            return;
          }
          const text = data.toString('utf8');
          clientWs.send(text);
          try {
            const parsed = JSON.parse(text);
            if (parsed.type === 'exit' && execWs === upstream) {
              closeExecSocket();
            }
          } catch {}
        });

        upstream.on('error', () => {
          if (execWs === upstream) {
            sendJson(clientWs, { type: 'stderr', data: 'Execution service unavailable.\n' });
            sendJson(clientWs, { type: 'exit', exitCode: 1, executionTimeMs: 0 });
            closeExecSocket();
          }
        });

        upstream.on('close', () => {
          if (execWs === upstream) {
            execWs = null;
            activeSessionId = null;
          }
        });
      }
    });

    clientWs.on('close', () => {
      closeExecSocket();
    });
  });
}

module.exports = { attachTerminalHandler };
