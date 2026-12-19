# Phase 4 — Load Testing & Capacity Benchmark Report

**Project:** Online Compiler & RCE Engine (`C:\Users\lakshman\Desktop\compiler`)  
**Date:** 2026-12-18  
**Target Stack:** Full Docker Compose Stack (`rce-frontend`, `rce-server`, `rce-workers`, `rce-redis`, `rce-executor-service`)

---

## 1. Environment Specifications

- **Host OS:** Windows with Docker Desktop (LinuxKit VM)
- **CPU:** 12 logical processors
- **Host RAM:** 16,495,096 KB (~15.73 GB total; ~2.5–3.0 GB free at idle before benchmark)
- **Disk:** 510.95 GB total, 255.34 GB free (~237.8 GB free)
- **Sandbox Image:** `judge0/judge0:1.13.1-extra`

---

## 2. Architecture & Concurrency Configuration (Unmodified)

| Parameter | Component | Configured Value |
| :--- | :--- | :--- |
| `MAX_CONCURRENT_INTERACTIVE` | `executor-service/src/interactiveHandler.js` | `10` active containers |
| `MAX_INTERACTIVE_WAIT_QUEUE` | `executor-service/src/interactiveHandler.js` | `50` queued (`60` total ceiling) |
| `WORKER_CONCURRENCY` | `workers/src/worker.js` | `2` concurrent batch jobs |
| `MAX_WS_CONNECTIONS` | `server/src/interactive.js` | `100` browser WebSockets |
| `MAX_QUEUED_JOBS` | `server/src/index.js` | `100` BullMQ waiting jobs |
| `RATE_MAX_REQUESTS` | `server/src/security.js` | `30` executions / `60s` per IP |
| Container Limits | `executor-service/src/sandboxRunner.js` | `256m` RAM/swap, `0.5` CPU, `64` PIDs, `--network none` |

---

## 3. Test Methodology

- **Harness:** `load-tests/benchmark.mjs` targeting `ws://127.0.0.1:5000/ws/terminal` and `http://127.0.0.1:5000/api/execute` + `/api/status/:jobId` (no Docker bypass).
- **Workloads:** Deterministic sum-of-squares programs rotated evenly across **Python 3**, **C (`gcc`)**, **C++ (`g++`)**, **Java (`javac`/`java`)**, and **JavaScript (`node`)**, with output verification (`333833500`).
- **Warm-Up & Repetitions:** Ran warm-up (`5` interactive, `5` batch), followed by 3 measured repetitions for stable stages (`5` and `10`), and single controlled bursts for `25` and `50`, spacing stages by 62s to clear the 60s rate-limit window.
- **Session vs. Job vs. Container Distinction:**
  - *Connected browser sessions:* Concurrent WebSocket connections (`5`, `10`, `25`, `50` up to `MAX_WS_CONNECTIONS=100`).
  - *Submitted jobs:* Total `run` / `POST /api/execute` requests accepted or rejected (`429`).
  - *Actively executing containers:* Capped by `MAX_CONCURRENT_INTERACTIVE=10` (interactive) and `WORKER_CONCURRENCY=2` (batch).

---

## 4. Interactive Benchmark Results

| Stage | Submitted | Succeeded | Failed (`429`) | Success % | Avg Exec (ms) | Median (ms) | P95 (ms) | P99 (ms) | Avg Queue Wait (ms) | Max Queue Wait (ms) | CPU Avg / Peak (%) | RAM Peak (MB) | Min Free RAM (MB) | Max Active Containers | Orphans |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `warmup-int` (5) | 5 | 5 | 0 | 100% | 1328 | 731 | 3338 | 3338 | 357 | 378 | 35 / 48 | 13478 | 2630 | 1 | 0 |
| `int-5-r1` | 5 | 5 | 0 | 100% | 1251 | 544 | 3751 | 3751 | 239 | 258 | 53 / 73 | 13611 | 2497 | 1 | 0 |
| `int-5-r2` | 5 | 5 | 0 | 100% | 2329 | 1179 | 5863 | 5863 | 426 | 454 | 67 / 71 | 13561 | 2547 | 1 | 0 |
| `int-5-r3` | 5 | 5 | 0 | 100% | 2266 | 1254 | 5355 | 5355 | 349 | 381 | 69 / 82 | 13569 | 2539 | 1 | 0 |
| `int-10-r1` | 10 | 10 | 0 | 100% | 3360 | 1893 | 7648 | 7648 | 670 | 783 | 14 / 22 | 13953 | 2155 | 2 | 0 |
| `int-10-r2` | 10 | 10 | 0 | 100% | 2523 | 994 | 7191 | 7191 | 529 | 626 | 37 / 37 | 13615 | 2493 | 2 | 0 |
| `int-10-r3` | 10 | 10 | 0 | 100% | 2470 | 1480 | 5479 | 5479 | 571 | 638 | 26 / 33 | 13536 | 2572 | 2 | 0 |
| `int-25-r1` | 25 | 25 | 0 | 100% | 1449 | 693 | 4608 | 4627 | 2911 | 4544 | 58 / 83 | 13519 | 2589 | 5 | 0 |
| `int-50-r1` | 50 | 30 | 20 (`429`) | 60% | 1554 | 688 | 5028 | 5098 | 2079 | 7580 | 50 / 71 | 13484 | 2624 | 6 | 0 |
| `int-100` | *Not Run* | — | — | — | — | — | — | — | — | — | — | — | — | — | — |

---

## 5. Batch Benchmark Results

| Stage | Submitted | Succeeded | Failed | Success % | Avg Exec (ms) | Median (ms) | P95 (ms) | P99 (ms) | Avg Queue Wait (ms) | Max Queue Wait (ms) | CPU Avg / Peak (%) | RAM Peak (MB) | Min Free RAM (MB) | Max Active Containers | Orphans |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `warmup-batch` (5) | 5 | 5 | 0 | 100% | 975 | 370 | 3047 | 3047 | 4033 | 7576 | 35 / 40 | 13547 | 2561 | 1 | 0 |
| `batch-5-r1` | 5 | 5 | 0 | 100% | 936 | 310 | 3015 | 3015 | 4088 | 7649 | 31 / 34 | 13537 | 2571 | 1 | 0 |
| `batch-5-r2` | 5 | 5 | 0 | 100% | 816 | 312 | 2621 | 2621 | 4155 | 7567 | 35 / 51 | 13549 | 2559 | 0 | 0 |
| `batch-5-r3` | 5 | 5 | 0 | 100% | 783 | 305 | 2547 | 2547 | 4062 | 7340 | 30 / 34 | 13252 | 2856 | 0 | 0 |
| `batch-10-r1` | 10 | 10 | 0 | 100% | 982 | 491 | 3615 | 3615 | 7140 | 14273 | 24 / 57 | 13304 | 2804 | 1 | 0 |
| `batch-10-r2` | 10 | 10 | 0 | 100% | 838 | 317 | 2788 | 2788 | 6643 | 14007 | 33 / 66 | 13372 | 2736 | 1 | 0 |
| `batch-10-r3` | 10 | 10 | 0 | 100% | 927 | 318 | 3373 | 3373 | 6575 | 13893 | 20 / 64 | 13295 | 2813 | 1 | 0 |
| `batch-25-r1` | 25 | 25 | 0 | 100% | 1114 | 342 | 3878 | 4031 | 12903 | 24099 | 28 / 73 | 13630 | 2478 | 2 | 0 |
| `batch-50` / `100` | *Not Run* | — | — | — | — | — | — | — | — | — | — | — | — | — | — |

---

## 6. Mixed Workload Results (50% Interactive / 50% Batch)

| Stage | Submitted | Succeeded | Failed | Success % | Avg Exec (ms) | Median (ms) | P95 (ms) | P99 (ms) | Avg Queue Wait (ms) | Max Queue Wait (ms) | CPU Avg / Peak (%) | RAM Peak (MB) | Min Free RAM (MB) | Max Active Containers | Orphans |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `mixed-10-r1` | 10 | 10 | 0 | 100% | 1140 | 455 | 3833 | 3833 | 2891 | 7739 | 28 / 51 | 13442 | 2666 | 1 | 0 |
| `mixed-25-r1` | 25 | 25 | 0 | 100% | 1412 | 838 | 4600 | 4638 | 5922 | 17675 | 43 / 69 | 13426 | 2682 | 4 | 0 |

---

## 7. Bottlenecks Discovered & Unexecuted Stages

1. **Per-IP Rate Limiter (`30` executions / `60s`):** At `int-50-r1`, `20/50` requests from `127.0.0.1` were rejected with `exitCode: 429`. Stages `batch-50`, `mixed-50`, and `100` (all modes) were not executed because single-IP bursts above `30` deterministically trigger `429` rejections, and `MAX_CONCURRENT_INTERACTIVE (10) + MAX_INTERACTIVE_WAIT_QUEUE (50) = 60` caps total interactive concurrency at `60`.
2. **Batch Worker Concurrency (`WORKER_CONCURRENCY=2`):** At `batch-25-r1`, execution stayed fast (`avgExecMs: 1114`), but queue wait grew linearly to `avgQueueWaitMs: 12903` (`max: 24099 ms`) because only 2 batch containers run at once.
3. **Java Compilation Latency:** Java `javac` + JVM startup (`~2.5–4.0s`) dominates P95/P99 latency across all stages (`~4.6–7.6s`), compared to Python/C/JS (`~240–700 ms`).
4. **Host RAM Headroom:** On this 16 GB Windows laptop with Docker Desktop + Judge0 containers already running, free RAM was `2.15–2.85 GB` (close to the `2.048 GB` safety floor).

---

## 8. Highest Stable Concurrency & 100-Execution Assessment

- **Highest Stable Concurrency Achieved (100% Success, 0 Timeouts, 0 Orphans):**
  - **Interactive:** **`25` simultaneous executions** (`25/25`, `maxQueueWait: 4544 ms`).
  - **Batch:** **`25` simultaneous executions** (`25/25`, `maxQueueWait: 24099 ms`).
  - **Mixed:** **`25` simultaneous executions** (`25/25`, `maxQueueWait: 17675 ms`).
- **Were 100 simultaneous executions achieved?** **No.** Single-node capacity is bounded by the `30/min` per-IP rate limit, the `60`-slot interactive queue ceiling (`10` running + `50` waiting), `WORKER_CONCURRENCY=2`, and `16 GB` host RAM.

---

## 9. Recommended Optimization Priorities

1. **Multi-Node Worker Scaling + Redis-Backed Rate Limiting:** Move rate-limit counters to Redis keyed by authenticated `req.user.id` (instead of IP, which penalizes shared university NATs) and scale `executor-service` + `workers` across dedicated Linux VMs.
2. **Increase `WORKER_CONCURRENCY` on Dedicated Execution Nodes:** Raising `WORKER_CONCURRENCY` from `2` to `8–12` on dedicated 16+ GB Linux nodes will cut `25`-job batch queue wait from `~24s` to `~4–6s`.
3. **Pre-Warm / Optimize Java Compilation:** Use a lighter JDK image or persistent JVM/classpath cache if Java throughput is a priority.
4. **Container-Per-Run Overhead:** Replacing `docker create + docker cp + docker start` (~200–300 ms overhead) with a pre-created container pool or `isolate` (used by Judge0) can significantly increase throughput per core.
