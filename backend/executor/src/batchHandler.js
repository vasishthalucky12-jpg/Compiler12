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

const BATCH_TIMEOUT_MS = Number(process.env.BATCH_TIMEOUT_MS) || 15000;
const MAX_OUTPUT_BYTES = Number(process.env.MAX_BATCH_OUTPUT_BYTES) || 64 * 1024;
const MAX_CODE_BYTES = Number(process.env.MAX_CODE_BYTES) || 64 * 1024;
const MAX_STDIN_BYTES = Number(process.env.MAX_STDIN_BYTES) || 64 * 1024;

async function handleBatchExecute(req, res) {
  const { jobId, language, code, stdin = '' } = req.body || {};

  if (!jobId || !isUuid(jobId)) {
    return res.status(400).json({ error: 'Invalid jobId.' });
  }
  const cfg = getLanguageConfig(language);
  if (!cfg) {
    return res.status(400).json({ error: 'Unsupported language.' });
  }
  if (typeof code !== 'string' || !code.trim()) {
    return res.status(400).json({ error: 'Missing or empty code.' });
  }
  if (Buffer.byteLength(code, 'utf8') > MAX_CODE_BYTES) {
    return res.status(413).json({ error: 'Source code exceeds size limit.' });
  }
  if (typeof stdin !== 'string' || Buffer.byteLength(stdin, 'utf8') > MAX_STDIN_BYTES) {
    return res.status(400).json({ error: 'Invalid or oversized stdin.' });
  }

  let jobDir = null;
  let containerId = null;
  try {
    jobDir = await prepareWorkspace(`batch-${jobId}`, cfg.filename, code);
    const created = await createHardenedContainer(cfg.image, cfg.batchCmd);
    if (!created.ok) {
      return res.status(500).json({ error: 'Failed to create sandbox container.' });
    }
    containerId = created.containerId;

    const copied = await copyWorkspaceToContainer(jobDir, containerId);
    if (!copied.ok) {
      return res.status(500).json({ error: 'Failed to initialize sandbox workspace.' });
    }

    const result = await new Promise((resolve) => {
      const executionStartedAt = Date.now();
      const child = attachContainerProcess(containerId);
      let stdout = '';
      let stderr = '';
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch {}
      }, BATCH_TIMEOUT_MS);

      child.stdout.on('data', (chunk) => {
        if (stdout.length < MAX_OUTPUT_BYTES) {
          stdout += chunk.toString('utf8').slice(0, MAX_OUTPUT_BYTES - stdout.length);
        }
      });

      child.stderr.on('data', (chunk) => {
        if (stderr.length < MAX_OUTPUT_BYTES) {
          stderr += chunk.toString('utf8').slice(0, MAX_OUTPUT_BYTES - stderr.length);
        }
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        const completedAt = Date.now();
        resolve({
          stdout,
          stderr: stderr || err.message,
          exitCode: 1,
          timedOut: false,
          executionStartedAt,
          completedAt,
          executionTimeMs: completedAt - executionStartedAt,
        });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        const completedAt = Date.now();
        resolve({
          stdout,
          stderr: timedOut ? `${stderr}\nExecution timed out after ${BATCH_TIMEOUT_MS}ms.`.trim() : stderr,
          exitCode: timedOut ? 124 : (code ?? 1),
          timedOut,
          executionStartedAt,
          completedAt,
          executionTimeMs: completedAt - executionStartedAt,
        });
      });

      if (stdin) {
        child.stdin.write(stdin);
      }
      child.stdin.end();
    });

    return res.json(result);
  } catch (err) {
    console.error('[Executor Batch] Error:', err.message);
    return res.status(500).json({ error: 'Batch execution failed.' });
  } finally {
    await removeContainer(containerId);
    await cleanupWorkspace(jobDir);
  }
}

module.exports = { handleBatchExecute };
