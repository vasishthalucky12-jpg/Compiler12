import { exec } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import WebSocket from '../server/node_modules/ws/wrapper.mjs';

const execAsync = promisify(exec);

const API_URL = process.env.API_URL || 'http://127.0.0.1:5000';
const WS_URL = process.env.WS_URL || 'ws://127.0.0.1:5000/ws/terminal';
const RESULTS_DIR = path.resolve('./results_p4_1_1');
fs.mkdirSync(RESULTS_DIR, { recursive: true });

const WORKLOADS = [
  {
    name: 'python-loop',
    language: 'python',
    code: 's = sum(i * i for i in range(1, 1001))\nprint("PY_SUM:", s)\n',
    expected: 'PY_SUM: 333833500',
  },
  {
    name: 'c-compile-run',
    language: 'c',
    code: '#include <stdio.h>\nint main(void){ long long s=0; for(int i=1;i<=1000;i++) s+=i*i; printf("C_SUM: %lld\\n", s); return 0; }\n',
    expected: 'C_SUM: 333833500',
  },
  {
    name: 'cpp-compile-run',
    language: 'cpp',
    code: '#include <iostream>\nint main(){ long long s=0; for(int i=1;i<=1000;i++) s+=1LL*i*i; std::cout << "CPP_SUM: " << s << std::endl; return 0; }\n',
    expected: 'CPP_SUM: 333833500',
  },
  {
    name: 'java-compile-run',
    language: 'java',
    code: 'public class Main { public static void main(String[] args) { long s = 0; for (int i = 1; i <= 1000; i++) s += (long)i * i; System.out.println("JAVA_SUM: " + s); } }\n',
    expected: 'JAVA_SUM: 333833500',
  },
  {
    name: 'js-io',
    language: 'javascript',
    code: 'let s = 0; for (let i = 1; i <= 1000; i++) s += i * i; console.log("JS_SUM:", s);\n',
    expected: 'JS_SUM: 333833500',
  },
];

// Nearest-rank percentile. Returns null if sample size is insufficient.
function percentile(sorted, p, minSamples = 1) {
  if (sorted.length < minSamples) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function computeAuthoritativeTimings(timings) {
  if (!timings) return { valid: false, reason: 'missing timings' };
  const { acceptedAt, startedAt, executionStartedAt, completedAt } = timings;
  if (
    typeof acceptedAt !== 'number' ||
    typeof startedAt !== 'number' ||
    typeof executionStartedAt !== 'number' ||
    typeof completedAt !== 'number'
  ) {
    return { valid: false, reason: 'incomplete timestamps' };
  }
  const monotonic =
    startedAt >= acceptedAt &&
    executionStartedAt >= startedAt &&
    completedAt >= executionStartedAt;
  if (!monotonic) {
    return { valid: false, reason: 'non-monotonic timestamps' };
  }
  return {
    valid: true,
    queueWaitMs: startedAt - acceptedAt,
    setupMs: executionStartedAt - startedAt,
    execTimeMs: completedAt - executionStartedAt,
    endToEndMs: completedAt - acceptedAt,
  };
}

async function sampleHostAndDocker() {
  const freeMemMB = Math.round(os.freemem() / (1024 * 1024));
  const totalMemMB = Math.round(os.totalmem() / (1024 * 1024));
  let cpuPct = null;
  let activeContainers = 0;

  const [cpuRes, dockerRes] = await Promise.allSettled([
    execAsync(
      'powershell -NoProfile -Command "(Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average"',
      { timeout: 3000 }
    ),
    execAsync('docker ps -q --filter "label=rce.managed=true"', { timeout: 3000 }),
  ]);

  if (cpuRes.status === 'fulfilled') {
    const val = Number(cpuRes.value.stdout.trim());
    if (!Number.isNaN(val)) cpuPct = val;
  }
  if (dockerRes.status === 'fulfilled') {
    const out = dockerRes.value.stdout.trim();
    activeContainers = out ? out.split(/\r?\n/).filter(Boolean).length : 0;
  }

  return { ts: Date.now(), freeMemMB, totalMemMB, cpuPct, activeContainers };
}

async function countOrphans() {
  try {
    const { stdout } = await execAsync('docker ps -aq --filter "label=rce.managed=true"', { timeout: 5000 });
    const out = stdout.trim();
    return out ? out.split(/\r?\n/).filter(Boolean).length : 0;
  } catch {
    return -1;
  }
}

function connectWs(timeoutMs = 15000) {
  return new Promise((resolve) => {
    const start = Date.now();
    const ws = new WebSocket(WS_URL);
    let done = false;

    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        try {
          ws.terminate();
        } catch {}
        resolve({ connected: false, connectMs: Date.now() - start, ws: null, error: 'WS connect timeout' });
      }
    }, timeoutMs);

    ws.once('open', () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve({ connected: true, connectMs: Date.now() - start, ws, error: null });
      }
    });

    ws.once('error', (err) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve({ connected: false, connectMs: Date.now() - start, ws: null, error: err.message });
      }
    });
  });
}

function executeOnWs(ws, workload, timeoutMs = 120000) {
  return new Promise((resolve) => {
    let sawQueued = false;
    let sawStarting = false;
    let sawRunning = false;
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          ws.terminate();
        } catch {}
        resolve({
          mode: 'interactive',
          workload: workload.name,
          accepted: sawStarting || sawQueued,
          ok: false,
          rejected429: false,
          rejectedQueueFull: false,
          timedOut: true,
          disconnected: false,
          timingsValid: false,
          queueWaitMs: null,
          setupMs: null,
          execTimeMs: null,
          endToEndMs: null,
          error: 'Client WS execution timeout',
        });
      }
    }, timeoutMs);

    ws.on('message', (raw) => {
      let m;
      try {
        m = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      if (m.type === 'status') {
        if (typeof m.status === 'string' && m.status.startsWith('queued')) sawQueued = true;
        else if (m.status === 'starting') sawStarting = true;
        else if (m.status === 'running') sawRunning = true;
      } else if (m.type === 'stdout') {
        stdout += m.data;
      } else if (m.type === 'stderr') {
        stderr += m.data;
      } else if (m.type === 'exit') {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          ws.close();
        } catch {}
        const rejected429 = m.exitCode === 429;
        const rejectedQueueFull = stderr.includes('queue is full');
        const accepted = !rejected429 && !rejectedQueueFull && (sawStarting || sawQueued || sawRunning || m.exitCode === 0);
        const ok = m.exitCode === 0 && stdout.includes(workload.expected);
        const t = computeAuthoritativeTimings(m.timings);
        resolve({
          mode: 'interactive',
          workload: workload.name,
          accepted,
          ok,
          rejected429,
          rejectedQueueFull,
          timedOut: m.exitCode === 124,
          disconnected: false,
          timingsValid: t.valid,
          queueWaitMs: t.valid ? t.queueWaitMs : null,
          setupMs: t.valid ? t.setupMs : null,
          execTimeMs: t.valid ? t.execTimeMs : null,
          endToEndMs: t.valid ? t.endToEndMs : null,
          error: ok ? null : stderr.trim().slice(0, 120) || `exit=${m.exitCode}`,
        });
      }
    });

    ws.on('close', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({
          mode: 'interactive',
          workload: workload.name,
          accepted: sawStarting || sawQueued,
          ok: false,
          rejected429: false,
          rejectedQueueFull: false,
          timedOut: false,
          disconnected: true,
          timingsValid: false,
          queueWaitMs: null,
          setupMs: null,
          execTimeMs: null,
          endToEndMs: null,
          error: 'WS closed before exit',
        });
      }
    });

    ws.send(JSON.stringify({ type: 'run', language: workload.language, code: workload.code }));
  });
}

async function runBatchOne(workload, timeoutMs = 120000) {
  const clientStart = Date.now();
  let httpStatus = 0;
  try {
    const res = await fetch(`${API_URL}/api/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: workload.language, code: workload.code }),
    });
    httpStatus = res.status;
    const created = await res.json().catch(() => ({}));
    if (res.status !== 202 || !created.jobId) {
      return {
        mode: 'batch',
        workload: workload.name,
        accepted: false,
        ok: false,
        httpStatus,
        rejected429: res.status === 429,
        rejectedQueueFull: res.status === 503,
        timedOut: false,
        disconnected: false,
        timingsValid: false,
        queueWaitMs: null,
        setupMs: null,
        execTimeMs: null,
        endToEndMs: null,
        error: created.error || `HTTP ${res.status}`,
      };
    }

    const deadline = clientStart + timeoutMs;
    while (Date.now() < deadline) {
      const stRes = await fetch(`${API_URL}/api/status/${created.jobId}`, {
        headers: { 'x-rce-session': created.sessionToken },
      });
      const st = await stRes.json().catch(() => ({}));
      if (st.status === 'completed') {
        const ok = st.result?.exitCode === 0 && (st.result?.stdout || '').includes(workload.expected);
        const t = computeAuthoritativeTimings(st.timings || st.result?.timings);
        return {
          mode: 'batch',
          workload: workload.name,
          accepted: true,
          ok,
          httpStatus: stRes.status,
          rejected429: false,
          rejectedQueueFull: false,
          timedOut: Boolean(st.result?.timedOut),
          disconnected: false,
          timingsValid: t.valid,
          queueWaitMs: t.valid ? t.queueWaitMs : null,
          setupMs: t.valid ? t.setupMs : null,
          execTimeMs: t.valid ? t.execTimeMs : null,
          endToEndMs: t.valid ? t.endToEndMs : null,
          error: ok ? null : (st.result?.stderr || '').slice(0, 120),
        };
      }
      if (st.status === 'failed') {
        return {
          mode: 'batch',
          workload: workload.name,
          accepted: true,
          ok: false,
          httpStatus: stRes.status,
          rejected429: false,
          rejectedQueueFull: false,
          timedOut: false,
          disconnected: false,
          timingsValid: false,
          queueWaitMs: null,
          setupMs: null,
          execTimeMs: null,
          endToEndMs: null,
          error: st.error || 'Job failed',
        };
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    return {
      mode: 'batch',
      workload: workload.name,
      accepted: true,
      ok: false,
      httpStatus: 202,
      rejected429: false,
      rejectedQueueFull: false,
      timedOut: true,
      disconnected: false,
      timingsValid: false,
      queueWaitMs: null,
      setupMs: null,
      execTimeMs: null,
      endToEndMs: null,
      error: 'Batch poll timeout',
    };
  } catch (err) {
    return {
      mode: 'batch',
      workload: workload.name,
      accepted: false,
      ok: false,
      httpStatus,
      rejected429: false,
      rejectedQueueFull: false,
      timedOut: false,
      disconnected: false,
      timingsValid: false,
      queueWaitMs: null,
      setupMs: null,
      execTimeMs: null,
      endToEndMs: null,
      error: err.message,
    };
  }
}

function summarizeSeries(values) {
  const sorted = values.filter((v) => typeof v === 'number').sort((a, b) => a - b);
  if (sorted.length === 0) return { avg: null, p50: null, p95: null, p99: null, max: null };
  return {
    avg: Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length),
    p50: percentile(sorted, 50, 1),
    p95: percentile(sorted, 95, 1),
    p99: percentile(sorted, 99, 20), // null when sample size < 20
    max: sorted[sorted.length - 1],
  };
}

async function runStage({ mode, concurrency, label }) {
  const samples = [];
  let sampling = false;
  let safetyAborted = false;
  let safetyReason = null;

  const sampler = setInterval(async () => {
    if (sampling) return;
    sampling = true;
    try {
      const s = await sampleHostAndDocker();
      samples.push(s);
      if (s.freeMemMB < 2048) {
        safetyAborted = true;
        safetyReason = `Available host RAM dropped to ${s.freeMemMB} MB (< 2048 MB)`;
      }
    } finally {
      sampling = false;
    }
  }, 500);

  let results = [];
  let connectedCount = null;
  let connectTimes = [];
  let wallTimeMs = 0;

  if (mode === 'interactive') {
    const conns = await Promise.all(Array.from({ length: concurrency }, () => connectWs()));
    connectedCount = conns.filter((c) => c.connected).length;
    connectTimes = conns.filter((c) => c.connected).map((c) => c.connectMs).sort((a, b) => a - b);

    // Measure wall time of execution phase ONLY (exclude WS connection establishment)
    const execPhaseStart = Date.now();
    results = await Promise.all(
      conns.map((c, i) => {
        if (!c.connected) {
          return Promise.resolve({
            mode: 'interactive',
            workload: WORKLOADS[i % WORKLOADS.length].name,
            accepted: false,
            ok: false,
            rejected429: false,
            rejectedQueueFull: false,
            timedOut: false,
            disconnected: true,
            timingsValid: false,
            queueWaitMs: null,
            setupMs: null,
            execTimeMs: null,
            endToEndMs: null,
            error: c.error,
          });
        }
        return executeOnWs(c.ws, WORKLOADS[i % WORKLOADS.length]);
      })
    );
    wallTimeMs = Date.now() - execPhaseStart;
  } else {
    const stageStart = Date.now();
    results = await Promise.all(
      Array.from({ length: concurrency }, (_, i) => runBatchOne(WORKLOADS[i % WORKLOADS.length]))
    );
    wallTimeMs = Date.now() - stageStart;
  }

  clearInterval(sampler);
  samples.push(await sampleHostAndDocker());
  await new Promise((r) => setTimeout(r, 800));
  const orphansAfter = await countOrphans();

  const okList = results.filter((r) => r.ok);
  const timedList = okList.filter((r) => r.timingsValid);
  const cpuVals = samples.map((s) => s.cpuPct).filter((v) => v !== null);
  const ramUsedVals = samples.map((s) => s.totalMemMB - s.freeMemMB);

  const summary = {
    label,
    mode,
    concurrency,
    connectedWs: connectedCount,
    avgConnectMs: connectTimes.length ? Math.round(connectTimes.reduce((a, b) => a + b, 0) / connectTimes.length) : null,
    p95ConnectMs: connectTimes.length ? percentile(connectTimes, 95, 1) : null,
    totalSubmitted: results.length,
    accepted: results.filter((r) => r.accepted).length,
    rejected429: results.filter((r) => r.rejected429).length,
    rejectedQueueFull: results.filter((r) => r.rejectedQueueFull).length,
    succeeded: okList.length,
    failed: results.length - okList.length,
    timeouts: results.filter((r) => r.timedOut).length,
    disconnects: results.filter((r) => r.disconnected).length,
    authoritativeTimingsCount: timedList.length,
    wallTimeMs,
    throughputJobsPerSec: wallTimeMs > 0 ? Number((okList.length / (wallTimeMs / 1000)).toFixed(2)) : 0,
    queueWaitMs: summarizeSeries(timedList.map((r) => r.queueWaitMs)),
    setupMs: summarizeSeries(timedList.map((r) => r.setupMs)),
    execTimeMs: summarizeSeries(timedList.map((r) => r.execTimeMs)),
    endToEndMs: summarizeSeries(timedList.map((r) => r.endToEndMs)),
    cpuAvgPct: cpuVals.length ? Math.round(cpuVals.reduce((a, b) => a + b, 0) / cpuVals.length) : null,
    cpuPeakPct: cpuVals.length ? Math.max(...cpuVals) : null,
    ramPeakMB: ramUsedVals.length ? Math.max(...ramUsedVals) : null,
    minFreeRamMB: Math.min(...samples.map((s) => s.freeMemMB)),
    maxActiveContainers: Math.max(...samples.map((s) => s.activeContainers)),
    orphansAfter,
    safetyAborted,
    safetyReason,
    sampleErrors: results.filter((r) => !r.ok).slice(0, 3).map((r) => `${r.workload}:${r.error}`),
  };

  console.log(JSON.stringify(summary));
  return summary;
}

const args = process.argv.slice(2);
const mode = args[0] || 'interactive';
const concurrency = Number(args[1]) || 25;
const label = args[2] || `${mode}-${concurrency}`;

const out = await runStage({ mode, concurrency, label });
fs.writeFileSync(path.join(RESULTS_DIR, `${label}.json`), JSON.stringify(out, null, 2));
