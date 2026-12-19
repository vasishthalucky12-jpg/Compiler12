const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const BASE_TMP_DIR = process.env.RCE_TMP_DIR || path.join(os.tmpdir(), 'rce-executor');

function execSimple(command, args, timeoutMs = 30000) {
  return new Promise((resolve) => {
    const p = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        p.kill('SIGKILL');
      } catch {}
    }, timeoutMs);

    p.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    p.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    p.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: err.message });
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function prepareWorkspace(jobId, filename, code) {
  const jobDir = path.join(BASE_TMP_DIR, jobId);
  await fs.mkdir(jobDir, { recursive: true });
  await fs.writeFile(path.join(jobDir, filename), code, 'utf8');
  return jobDir;
}

async function cleanupWorkspace(jobDir) {
  if (!jobDir) return;
  await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
}

async function createHardenedContainer(image, cmd) {
  const args = [
    'create',
    '-i',
    '--entrypoint',
    '',
    '--label',
    'rce.managed=true',
    '--user',
    '1000:999',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    '--network',
    'none',
    '--memory',
    '256m',
    '--memory-swap',
    '256m',
    '--cpus',
    '0.5',
    '--pids-limit',
    '64',
    '--tmpfs',
    '/tmp:rw,exec,nosuid,nodev,size=64m',
    '--tmpfs',
    '/var/tmp:rw,noexec,nosuid,nodev,size=16m',
    '--tmpfs',
    '/home/judge0:rw,noexec,nosuid,nodev,size=16m',
    '--tmpfs',
    '/run/lock:rw,noexec,nosuid,nodev,size=4m',
    '--ulimit',
    'fsize=10485760',
    '--ulimit',
    'nofile=128:128',
    image,
    ...cmd,
  ];
  const res = await execSimple('docker', args, 30000);
  if (res.code !== 0) {
    return { ok: false, error: res.stderr || 'Failed to create sandbox container.', code: res.code };
  }
  return { ok: true, containerId: res.stdout.trim() };
}

async function copyWorkspaceToContainer(jobDir, containerId) {
  const res = await execSimple('docker', ['cp', jobDir, `${containerId}:/code`], 15000);
  return { ok: res.code === 0, error: res.stderr, code: res.code };
}

function attachContainerProcess(containerId) {
  return spawn('docker', ['start', '-a', '-i', containerId], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

async function removeContainer(containerId) {
  if (!containerId) return;
  await execSimple('docker', ['rm', '-f', containerId], 10000).catch(() => {});
}

async function reapOrphanedContainers() {
  const res = await execSimple('docker', ['ps', '-aq', '--filter', 'label=rce.managed=true'], 10000);
  if (res.code !== 0 || !res.stdout.trim()) return 0;
  const ids = res.stdout.trim().split(/\r?\n/).filter(Boolean);
  if (ids.length > 0) {
    await execSimple('docker', ['rm', '-f', ...ids], 15000);
  }
  return ids.length;
}

module.exports = {
  prepareWorkspace,
  cleanupWorkspace,
  createHardenedContainer,
  copyWorkspaceToContainer,
  attachContainerProcess,
  removeContainer,
  reapOrphanedContainers,
};
