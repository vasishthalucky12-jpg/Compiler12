# Phase 4.1.1 — Benchmark Measurement Audit & Production Configuration Verification

**Project:** Online Compiler & RCE Engine (`C:\Users\lakshman\Desktop\compiler`)  
**Date:** 2026-12-18  
**Previous Report:** [PHASE_4_1_EXTENDED_LOAD_TEST_REPORT.md](file:///c:/Users/lakshman/Desktop/compiler/PHASE_4_1_EXTENDED_LOAD_TEST_REPORT.md)  
**Target Stack:** Restored Production Docker Compose Stack (`docker-compose.yml` only, no benchmark overrides)

---

## 1. Identified Measurement Defects

1. **Report Formula Typo & Poll-Inferred Batch Queue Wait:**
   - The Phase 4.1 report text misstated the formula as `acceptedAt - execTimeMs`.
   - The actual Phase 4.1 harness (`load-tests/benchmark.mjs`) computed `Math.max(0, Date.now() - acceptedAt - execTimeMs)` inside the polling loop, which conflated **true BullMQ queue wait**, **container setup time** (`docker create` + `docker cp`), **HTTP round-trip time**, and **0–100 ms polling latency** into a single `queueWaitMs` number.
2. **Client-Side Interactive Timestamps:**
   - Interactive `queueWaitMs` and `setupMs` were previously computed from client-side `Date.now()` upon receiving WebSocket status frames rather than authoritative executor-side timestamps.
3. **Interactive Wall Time Mixed With Connection Time:**
   - Earlier `throughput` calculations were derived from total stage wall time rather than explicitly separating `connectWs()` from the execution phase.
4. **No Monotonicity Validation:**
   - Timestamps were not checked for `startedAt >= acceptedAt`, `executionStartedAt >= startedAt`, and `completedAt >= executionStartedAt`.

---

## 2. Files Changed

Minimal, read-only timing instrumentation was added without changing execution, security, or Docker isolation architecture:

- [server/src/index.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/index.js):
  - Captures `acceptedAt = Date.now()` when enqueuing a BullMQ job, stores it in `job.data.acceptedAt`, and returns `acceptedAt` on `POST /api/execute` and `timings` on `GET /api/status/:jobId`.
- [workers/src/worker.js](file:///c:/Users/lakshman/Desktop/compiler/workers/src/worker.js):
  - Captures `startedAt = Date.now()` when the worker begins processing the job and attaches `timings: { acceptedAt, startedAt, executionStartedAt, completedAt }` to the returned job value.
- [executor-service/src/batchHandler.js](file:///c:/Users/lakshman/Desktop/compiler/executor-service/src/batchHandler.js):
  - Captures `executionStartedAt` immediately before `attachContainerProcess(containerId)` and `completedAt` on container `close`/`error`.
- [executor-service/src/interactiveHandler.js](file:///c:/Users/lakshman/Desktop/compiler/executor-service/src/interactiveHandler.js):
  - Captures `acceptedAt`, `queuedAt`, `startedAt`, `executionStartedAt`, and `completedAt` on the executor, stamps `ts` on status events, and includes `timings` in the `exit` message.
- [load-tests/benchmark.mjs](file:///c:/Users/lakshman/Desktop/compiler/load-tests/benchmark.mjs):
  - Uses authoritative server-side timestamps for both modes, validates monotonicity (`computeAuthoritativeTimings`), computes nearest-rank P50/P95/P99 (`p99 = null` when `n < 20`), measures `wallTimeMs` of the execution phase separately from `connectWs()`, and excludes rejected submissions from `throughputJobsPerSec`.

---

## 3. Corrected Timing Formulas

For every completed job with verified monotonic server-side timestamps:

```text
queueWaitMs = startedAt - acceptedAt
setupMs     = executionStartedAt - startedAt
execTimeMs  = completedAt - executionStartedAt
endToEndMs  = completedAt - acceptedAt
```

And at stage level:

```text
throughputJobsPerSec = succeeded / (wallTimeMs / 1000)
```

- Percentiles use **nearest-rank** (`Math.ceil((p / 100) * n) - 1`).
- `p99` is explicitly returned as `null` (unavailable) whenever sample size `< 20`.
- `maxActiveContainers` counts live `docker ps -q --filter "label=rce.managed=true"` containers, not connected WebSockets.

---

## 4. Production Configuration Verification (`docker inspect`)

Rebuilt `executor-service`, `server`, and `workers` and restarted **only** `docker-compose.yml` (`docker compose -f docker-compose.yml up -d --build --force-recreate executor-service server workers`). Effective configuration of all 5 running containers (secrets masked):

| Container | Ports Published | Networks | Mounts | Notable Env Vars |
| :--- | :---: | :--- | :--- | :--- |
| `rce-redis` | None | `compiler_rce-internal` | `compiler_redis_data -> /data` | `REDIS_PASSWORD=<SET>` (healthy) |
| `rce-executor-service` | None (`6000` internal) | `compiler_rce-internal` | `/var/run/docker.sock -> /var/run/docker.sock` | `EXECUTOR_AUTH_TOKEN=<SET>`, `EXECUTOR_HOST=0.0.0.0`, `EXECUTOR_PORT=6000` (default `MAX_CONCURRENT_INTERACTIVE=10`) |
| `rce-server` | `5000/tcp` | `compiler_rce-internal`, `compiler_rce-public` | None | `REDIS_PASSWORD=<SET>`, `EXECUTOR_AUTH_TOKEN=<SET>`, `CORS_ORIGIN=http://localhost:5173` (default `30/min` rate limit, `100` WS, `100` queue) |
| `rce-workers` | None | `compiler_rce-internal` | None | `REDIS_PASSWORD=<SET>`, `EXECUTOR_AUTH_TOKEN=<SET>` (default `WORKER_CONCURRENCY=2`) |
| `rce-frontend` | `5173/tcp` | `compiler_rce-public` | None | `VITE_API_URL=http://localhost:5000` |

- **Confirmed:** Production `docker-compose.yml` is unchanged; zero `BENCH_*` overrides are active; Redis auth is enabled; only `rce-executor-service` mounts `/var/run/docker.sock`.

---

## 5. Validation Benchmark Results (25 Interactive / 25 Batch)

*The 100-job batch test was intentionally **not** repeated on this 16 GB laptop.*

| Metric | `p411-int10-c25` (Interactive, 10 Active) | `p411-bat2-c25` (Batch, 2 Workers) |
| :--- | :---: | :---: |
| Connected WS | 25 / 25 (`avg: 30 ms`, `p95: 42 ms`) | — |
| Submitted / Accepted / Succeeded | 25 / 25 / **25** (0 failed, 0 `429`, 0 timeouts) | 25 / 25 / **25** (0 failed, 0 `429`, 0 timeouts) |
| Authoritative Timings Count | **25 / 25** (all monotonic) | **25 / 25** (all monotonic) |
| Wall Time (exec phase) | 8,252 ms | 15,048 ms |
| Throughput (`succeeded / wallTime`) | **3.03 jobs/s** | **1.66 jobs/s** |
| **Queue Wait (`avg / p50 / p95 / p99 / max`)** | `1,449 / 1,439 / 3,701 / 3,728 / 3,728 ms` | `5,468 / 5,405 / 11,224 / 11,672 / 11,672 ms` |
| **Setup Time (`avg / p50 / p95 / p99 / max`)** | `389 / 382 / 503 / 565 / 565 ms` | `153 / 147 / 195 / 205 / 205 ms` |
| **Exec Time (`avg / p50 / p95 / p99 / max`)** | `1,799 / 950 / 5,874 / 5,894 / 5,894 ms` | `912 / 293 / 3,098 / 3,417 / 3,417 ms` |
| **End-to-End (`avg / p50 / p95 / p99 / max`)** | `3,637 / 3,557 / 7,314 / 8,159 / 8,159 ms` | `6,533 / 6,250 / 11,762 / 14,785 / 14,785 ms` |
| Sum Check (`queue + setup + exec == e2e`) | `1449 + 389 + 1799 = 3637 ms` (exact) | `5468 + 153 + 912 = 6533 ms` (exact) |
| CPU Avg / Peak | 59% / 91% | 56% / 70% |
| RAM Peak Used / Min Free | 13,566 MB / 2,542 MB | 13,465 MB / 2,643 MB |
| Max Active Containers / Orphans After | 4 / **0** | 2 / **0** |

### Comparison With Phase 4.1
- **Batch `p41-bat2-c25` vs `p411-bat2-c25`:**
  - Phase 4.1 reported `avgQueueWaitMs: 5,868 ms` (`max: 12,661 ms`) because it folded container setup and polling latency into queue wait.
  - Phase 4.1.1 isolates true queue wait at **`5,468 ms` (`max: 11,672 ms`)**, true setup time at **`153 ms`**, and true execution at **`912 ms`** (exact additive reconciliation).
- **Interactive `p41-int10-c25` vs `p411-int10-c25`:**
  - Phase 4.1 reported `avgQueueWaitMs: 1,424 ms` and `avgExecMs: 1,743 ms`; Phase 4.1.1 confirms nearly identical authoritative values (`1,449 ms` queue wait, `389 ms` setup, `1,799 ms` exec) and cleanly reconciles `endToEndMs = 3,637 ms`.

---

## 6. Remaining Limitations

1. **Cross-container clock assumption:** `server`, `workers`, and `executor-service` run inside Docker Desktop's shared Linux VM clock, so `Date.now()` is consistent on a single node; multi-node production deployments should use monotonic durations per service or NTP-synchronized clocks (and prefer OpenTelemetry spans).
2. **In-memory rate limits & single-node Docker:** Unchanged by design in Phase 4.1.1.
3. **100-job batch laptop RAM ceiling:** Not repeated per instructions; dedicated Linux worker VMs are required for high-concurrency batch workloads.
