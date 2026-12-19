const http = require('http');
const https = require('https');

const EXECUTOR_HTTP_URL = process.env.EXECUTOR_HTTP_URL || 'http://127.0.0.1:6000';
const EXECUTOR_AUTH_TOKEN = process.env.EXECUTOR_AUTH_TOKEN;
const EXECUTOR_HTTP_TIMEOUT_MS = Number(process.env.EXECUTOR_HTTP_TIMEOUT_MS) || 25000;

if (!EXECUTOR_AUTH_TOKEN || Buffer.byteLength(EXECUTOR_AUTH_TOKEN, 'utf8') < 32) {
  console.error('FATAL: EXECUTOR_AUTH_TOKEN must be set and at least 32 bytes long.');
  process.exit(1);
}

function executeCode({ jobId, language, code, stdin = '' }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };

    const target = new URL('/internal/batch/execute', EXECUTOR_HTTP_URL);
    const transport = target.protocol === 'https:' ? https : http;
    const body = JSON.stringify({ jobId, language, code, stdin });

    const req = transport.request(
      {
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: target.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'x-executor-token': EXECUTOR_AUTH_TOKEN,
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => (raw += chunk.toString('utf8')));
        res.on('aborted', () => finish(new Error('Executor response aborted prematurely.')));
        res.on('end', () => {
          if (!res.complete) {
            return finish(new Error('Executor response incomplete.'));
          }
          let data;
          try {
            data = JSON.parse(raw);
          } catch {
            return finish(new Error('Invalid JSON response from executor service.'));
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return finish(new Error(data.error || `Executor service returned HTTP ${res.statusCode}`));
          }
          return finish(null, data);
        });
      }
    );

    req.setTimeout(EXECUTOR_HTTP_TIMEOUT_MS, () => {
      req.destroy(new Error(`Executor HTTP request timed out after ${EXECUTOR_HTTP_TIMEOUT_MS}ms`));
    });

    req.on('error', (err) => finish(err));
    req.write(body);
    req.end();
  });
}

module.exports = { executeCode };
