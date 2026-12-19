const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');
const { isAuthorizedRequest, requireInternalAuth } = require('./auth');
const { attachInteractiveHandler } = require('./interactiveHandler');
const { handleBatchExecute } = require('./batchHandler');
const { reapOrphanedContainers } = require('./sandboxRunner');

const PORT = Number(process.env.EXECUTOR_PORT) || 6000;
const HOST = process.env.EXECUTOR_HOST || '0.0.0.0';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '192kb' }));

app.get('/internal/health', requireInternalAuth, (_req, res) => {
  res.json({ status: 'ok', service: 'executor-service' });
});

app.post('/internal/batch/execute', requireInternalAuth, handleBatchExecute);

const server = http.createServer(app);
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 128 * 1024,
});

server.on('upgrade', (req, socket, head) => {
  const urlPath = (req.url || '').split('?')[0];
  if (urlPath !== '/internal/terminal') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }
  if (!isAuthorizedRequest(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

attachInteractiveHandler(wss);

reapOrphanedContainers()
  .then((count) => {
    if (count > 0) console.log(`[Executor] Reaped ${count} orphaned container(s) on startup.`);
  })
  .catch(() => {});

server.listen(PORT, HOST, () => {
  console.log(`Executor Service listening on ${HOST}:${PORT} (Docker authority only)`);
});
