# Phase 4.1 — Extended Capacity Benchmark Report

**Project:** Online Compiler & RCE Engine (`C:\Users\lakshman\Desktop\compiler`)  
**Date:** 2026-12-18  
**Previous Report:** [PHASE_4_LOAD_TEST_REPORT.md](file:///c:/Users/lakshman/Desktop/compiler/PHASE_4_LOAD_TEST_REPORT.md)  
**Target Stack:** Docker Compose (`rce-frontend`, `rce-server`, `rce-workers`, `rce-redis`, `rce-executor-service`) with isolated benchmark override [docker-compose.bench.yml](file:///c:/Users/lakshman/Desktop/compiler/docker-compose.bench.yml).

---

## 1. Benchmark Harness Corrections ([load-tests/benchmark.mjs](file:///c:/Users/lakshman/Desktop/compiler/load-tests/benchmark.mjs))

The Phase 4 harness was audited and updated before running Phase 4.1:

1. **Separated connection establishment from execution:** Interactive runs now open all WebSocket connections first (`connectWs()`), recording `connectedWs`, `avgConnectMs`, and `p95ConnectMs` independently of job submission and container execution.
2. **Accurate queue wait vs. setup vs. execution timing:** Interactive runs now track `queuedAt`, `startingAt`, and `runningAt` server status events, reporting `queueWaitMs = startingAt - submittedAt`, `setupMs = runningAt - startingAt`, and `execTimeMs` directly from the executor's `exit` payload. Batch polling interval was tightened from `250 ms` to `100 ms` and `queueWaitMs` is computed from `acceptedAt` (HTTP `202`) minus `execTimeMs`.
3. **Statistically valid percentiles:** Replaced `Math.floor((p/100)*n)` with nearest-rank `Math.ceil((p/100)*n) - 1`; `p99TotalMs` is reported only when `succeeded >= 20`.
4. **Separate failure accounting:** Explicitly separates `accepted`, `rejected429`, `rejectedQueueFull`, `timeouts`, and `disconnects` instead of folding rejections into a single failure counter.
5. **Non-blocking resource sampling:** Replaced blocking `execSync` calls with `async` `promisify(exec)` running `Promise.allSettled` for CPU and `docker ps -q --filter "label=rce.managed=true"` every `500 ms` without overlapping ticks.
6. **Isolated benchmark config:** Added [docker-compose.bench.yml](file:///c:/Users/lakshman/Desktop/compiler/docker-compose.bench.yml) with `BENCH_RATE_LIMIT=150`, `BENCH_DAILY_QUOTA=2000`, `BENCH_MAX_WS=150`, `BENCH_MAX_BATCH_QUEUE=200`, `BENCH_INTERACTIVE_QUEUE=120`, and `BENCH_INTERACTIVE_TIMEOUT_MS=120000`. All Docker sandbox limits, Redis auth (`--requirepass`), `EXECUTOR_AUTH_TOKEN`, and single-authority `executor-service` socket isolation remained unchanged. Production [docker-compose.yml](file:///c:/Users/lakshman/Desktop/compiler/docker-compose.yml) was **not** modified.

---

## 2. Connected-User & Submission Results (Interactive WebSocket, 10 Active Containers)

| Stage | Connected WS | Avg / P95 Connect (ms) | Submitted | Accepted | Rejected (`429` / Queue) | Succeeded | Failed / Timeouts / Disconnects | Wall Time (ms) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `p41-int10-c25` | **25 / 25** | 31 / 38 | 25 | 25 | 0 / 0 | **25** (100%) | 0 / 0 / 0 | 7,836 |
| `p41-int10-c50` | **50 / 50** | 46 / 72 | 50 | 50 | 0 / 0 | **50** (100%) | 0 / 0 / 0 | 21,731 |
| `p41-int10-c100` | **100 / 100** | 87 / 137 | 100 | 100 | 0 / 0 | **100** (100%) | 0 / 0 / 0 | 39,491 |

---

## 3. Batch Submission Results (2 Workers)

| Stage | Submitted | Accepted | Rejected (`429` / Queue) | Succeeded | Failed / Timeouts | Wall Time (ms) | Safety Flag |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `p41-bat2-c25` | 25 | 25 | 0 / 0 | **25** (100%) | 0 / 0 | 15,900 | `false` |
| `p41-bat2-c50` | 50 | 50 | 0 / 0 | **50** (100%) | 0 / 0 | 57,501 | `false` |
| `p41-bat2-c100` | 100 | 100 | 0 / 0 | **100** (100%) | 0 / 0 | 94,495 | **`true`** (Free RAM hit `1758 MB` < `2048 MB`) |

---

## 4. Execution Throughput & Latency Breakdown

### Interactive Execution (`MAX_CONCURRENT_INTERACTIVE=10`)

| Stage | Throughput (jobs/s) | Avg Exec (ms) | Median Exec (ms) | P95 Exec (ms) | Avg Queue Wait (ms) | Max Queue Wait (ms) | P95 Total (ms) | P99 Total (ms) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `p41-int10-c25` | **3.19** | 1,743 | 822 | 5,371 | 1,424 | 3,753 | 7,331 | 7,790 |
| `p41-int10-c50` | **2.30** | 2,926 | 1,157 | 10,199 | 5,897 | 15,770 | 20,070 | 21,646 |
| `p41-int10-c100` | **2.53** | 2,808 | 1,300 | 10,199 | 13,212 | 33,372 | 34,454 | 37,556 |

### Batch Execution (`WORKER_CONCURRENCY=2`)

| Stage | Throughput (jobs/s) | Avg Exec (ms) | Median Exec (ms) | P95 Exec (ms) | Avg Queue Wait (ms) | Max Queue Wait (ms) | P95 Total (ms) | P99 Total (ms) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `p41-bat2-c25` | **1.57** | 982 | 308 | 3,652 | 5,868 | 12,661 | 13,143 | 15,879 |
| `p41-bat2-c50` | **0.87** | 1,882 | 781 | 7,365 | 28,974 | 53,169 | 53,693 | 57,436 |
| `p41-bat2-c100` | **1.06** | 1,603 | 592 | 5,782 | 46,240 | 90,958 | 88,651 | 92,267 |

---

## 5. Resource Utilization & Container Counts

| Stage | CPU Avg / Peak (%) | RAM Peak Used (MB) | Min Free RAM (MB) | Max Active Containers | Orphans After |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `p41-int10-c25` | 23 / 30 | 13,598 | 2,510 | 7 | 0 |
| `p41-int10-c50` | 10 / 19 | 13,611 | 2,497 | 8 | 0 |
| `p41-int10-c100` | 60 / **93** | 13,649 | 2,459 | 8 | 0 |
| `p41-bat2-c25` | 67 / 80 | 13,555 | 2,553 | 2 | 0 |
| `p41-bat2-c50` | 30 / 60 | 13,655 | 2,453 | 2 | 0 |
| `p41-bat2-c100` | 56 / 76 | **14,350** | **1,758** *(below 2 GB floor)* | 2 | 0 |

> **Note:** On the 16 GB Windows host (`16,495,096 KB` total), baseline free RAM was `~2.5–3.0 GB` with Docker Desktop, the IDE, and background Judge0 containers already running. `p41-bat2-c100` triggered the harness RAM safety flag (`minFreeRamMB: 1758 MB`, threshold `2048 MB`).

---

## 6. Step 5 Controlled Concurrency Sweeps (`15`/`20` Interactive, `4`/`6` Batch)

**Status: Not executed (stopped per Step 5 safety rule).**

Because `p41-bat2-c100` caused available host RAM to drop below the mandatory **2 GB safety floor** (`1,758 MB` free) and `p41-int10-c100` spiked CPU to **`93%`**, increasing `MAX_CONCURRENT_INTERACTIVE` to `15`/`20` or `WORKER_CONCURRENCY` to `4`/`6` on this 16 GB development laptop was intentionally skipped to preserve host stability.

---

## 7. Key Questions Answered Directly

| Question | Answer | Evidence |
| :--- | :--- | :--- |
| **Were 100 connected users supported?** | **Yes** | `100/100` simultaneous WebSocket connections established (`avgConnectMs: 87`, `p95ConnectMs: 137`, `0` disconnects). |
| **Were 100 submissions accepted?** | **Yes (with benchmark rate/queue config)** | Both `p41-int10-c100` (`100/100` WS) and `p41-bat2-c100` (`100/100` HTTP `202` → completed) completed with `0` failures, `0` timeouts, and `0` orphans. |
| **Were 100 simultaneous active containers tested?** | **No** | Peak observed active containers were **`8`** (interactive, capped at `10`) and **`2`** (batch, capped at `2`). Running 100 simultaneous 256 MB containers would require `>25 GB` RAM for containers alone and is unsafe on a 16 GB laptop. |
| **Highest stable concurrency (within 2 GB RAM safety floor)** | **100 queued interactive sessions (`10` active) / 50 queued batch jobs (`2` active)** | `p41-int10-c100` stayed above 2 GB free (`2,459 MB`). `p41-bat2-c50` stayed above 2 GB free (`2,453 MB`), while `p41-bat2-c100` dipped to `1,758 MB`. |

---

## 8. Actual Bottlenecks

1. **Batch worker parallelism (`WORKER_CONCURRENCY=2`):** At 100 batch jobs, `avgQueueWaitMs` hit `46.2s` (`max: 91.0s`) even though `avgExecMs` was only `1.6s`.
2. **Java compilation & JVM startup:** Drives P95 execution time to `~5.4–10.2s` under contention (vs. `~0.3–1.3s` median across the mixed language set).
3. **Host RAM headroom on Windows Docker Desktop:** With ~13.5 GB already committed at idle, the 16 GB laptop cannot safely push active container counts beyond `10`.
4. **Per-job Docker CLI overhead:** `docker create` + `docker cp` + `docker start` + `docker rm` adds ~200–400 ms per run and CPU spikes (`93%` peak at `p41-int10-c100`).

---

## 9. Recommended Dedicated Linux Server Specifications

| Target Scale | Nodes / Topology | CPU & RAM per Worker Node | Configured Concurrency |
| :--- | :--- | :--- | :--- |
| **Classroom (50–100 students, bursty)** | 1 API/Redis node + 1 dedicated Executor Linux VM | 8 vCPU, 16 GB RAM, SSD | `MAX_CONCURRENT_INTERACTIVE=15`, `WORKER_CONCURRENCY=6` |
| **Institutional (500 enrolled, ~50–100 simultaneous submissions)** | 1 API/Redis node + 2–3 dedicated Executor Linux VMs | 16 vCPU, 32 GB RAM, NVMe SSD | `MAX_CONCURRENT_INTERACTIVE=20`/node, `WORKER_CONCURRENCY=10`/node |
| **Heavy Exam Spike (100+ simultaneous active containers)** | 1 load-balanced API tier + 4+ Executor VMs (with Redis rate limiting + `rce.executor_id` orphan scoping) | 16 vCPU, 32–64 GB RAM, NVMe SSD | `25–30` active containers per VM |

To restore production limits after benchmarking:
```powershell
docker compose up -d
```
