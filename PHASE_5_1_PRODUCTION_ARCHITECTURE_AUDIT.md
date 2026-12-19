# Phase 5.1 — Production Architecture & Scalability Audit

**Project:** Online Compiler & RCE Engine (`C:\Users\lakshman\Desktop\compiler`)  
**Audit Mode:** Read-Only Architecture & Security Audit (no source/config files modified)  
**Date:** 2026-12-18

---

## 1. Current Architecture Diagram

```mermaid
flowchart LR
    Browser["Browser (Monaco IDE :5173)"] -->|"HTTP / WS (ws://localhost:5000)"| Server["rce-server (Express + WS Gateway :5000)\nIn-memory rate limits & single executor URL"]
    Server -->|"BullMQ (code-execution)"| Redis["rce-redis (Redis 7.2.4 :6379)\nInternal only, --requirepass"]
    Server -->|"Internal WS + x-executor-token"| Exec["rce-executor-service (:6000)\nONLY Docker socket authority"]
    Redis -->|"BullMQ Consumer (concurrency=2)"| Worker["rce-workers\nNo Docker access"]
    Worker -->|"Internal HTTP + x-executor-token"| Exec
    Exec -->|"/var/run/docker.sock"| Docker["Single Docker Daemon"]
    Docker -->|"--network none, --user 1000:999\n--cap-drop=ALL, --tmpfs, --ulimit"| Sandbox["Ephemeral Sandbox Containers\n(judge0/judge0:1.13.1-extra)"]
```

---

## 2. Interactive Execution Flow (End-to-End)

1. Browser connects to `ws://localhost:5000/ws/terminal` (`frontend/public/index.html:85,182`) and sends `{ type: "run", language, code }`.
2. `server/src/interactive.js` checks `MAX_WS_CONNECTIONS` (`100`), applies in-memory `checkRateAndQuota(clientKey)` (`server/src/security.js:106`), validates `ALLOWED_LANGUAGES` and `MAX_CODE_BYTES` (`64 KB`), generates server-side `ownerId` (`crypto.randomBytes(16)`) and `sessionId` (`crypto.randomUUID()`), and opens a WebSocket to the single configured `EXECUTOR_WS_URL` with `x-executor-token`.
3. `executor-service/src/index.js:28-43` verifies the internal token in constant time (`auth.js:9-23`) and dispatches to `interactiveHandler.js`.
4. `interactiveHandler.js` acquires a semaphore slot (`MAX_CONCURRENT_INTERACTIVE=10`, queue `50`), calls `sandboxRunner.js` (`prepareWorkspace` -> `createHardenedContainer` -> `copyWorkspaceToContainer` -> `attachContainerProcess`), and streams `stdout`/`stderr` (capped at `256 KB`), `stdin`, `eof`, and `stop` with `{ sessionId, ownerId }` ownership verification.
5. On exit, stop, timeout (`60s`), or WS disconnect, `cleanup()` kills the process, runs `docker rm -f`, deletes the temp directory, and releases the semaphore slot.

---

## 3. Batch Execution Flow (End-to-End)

1. Client sends `POST /api/execute` with `{ language, code, stdin }` (`server/src/index.js:80`).
2. `server` checks in-memory rate/quota limits, validates inputs and `MAX_QUEUED_JOBS` (`100`), issues/verifies HMAC-signed `rce_sid` cookie or `x-rce-session` header (`server/src/security.js:36-92`), records `acceptedAt = Date.now()`, enqueues a BullMQ job (`attempts: 1`) into Redis (`code-execution`), and returns HTTP `202` with `{ jobId, status: "queued", acceptedAt }`.
3. `workers/src/worker.js` (`concurrency: 2`) dequeues the job, records `startedAt = Date.now()`, and posts `{ jobId, language, code, stdin }` via `http.request` (`workers/src/executor.js:23`, `25s` timeout) to the single `EXECUTOR_HTTP_URL` with `x-executor-token`.
4. `executor-service/src/batchHandler.js` uses `sandboxRunner.js` to create, copy, run (`15s` timeout, `64 KB` output cap), and destroy the container, returning `{ stdout, stderr, exitCode, timedOut, executionStartedAt, completedAt, executionTimeMs }`.
5. Client polls `GET /api/status/:jobId` (`server/src/index.js:159`), which verifies UUID format and constant-time session ownership (`timingSafeMatch(caller.ownerId, job.data.ownerId)`).

---

## 4. Single-Node Limitations (Verified Facts)

| Limitation | Exact Location | Impact on Scaling |
| :--- | :--- | :--- |
| **In-memory rate limits & daily quotas** | `server/src/security.js:3-4` (`rateBuckets`, `quotaBuckets = new Map()`) | State resets on restart; multiple `server` replicas do not share limits. |
| **Global orphan container reaper** | `executor-service/src/sandboxRunner.js:51,105` (`label=rce.managed=true`) | Restarting one executor on a shared Docker daemon would kill containers owned by another executor. |
| **Single hardcoded executor URL** | `server/src/interactive.js:5` (`EXECUTOR_WS_URL`), `workers/src/executor.js:4` (`EXECUTOR_HTTP_URL`), `docker-compose.yml:49,69` | API server and batch workers can each talk to only one `executor-service`. No discovery, health-aware routing, or failover exists. |
| **Frontend hardcoded `ws://localhost:5000`** | `frontend/public/index.html:85` | Breaks immediately when deployed behind a domain/HTTPS reverse proxy (`wss://`). |
| **Localhost / single-daemon defaults** | `server/src/index.js:19,22`, `workers/src/worker.js:5` | Defaults assume single-host Redis and localhost CORS. |
| **Unstructured logging & no metrics** | All `console.log`/`console.error` calls | No Prometheus/OpenTelemetry metrics, correlation IDs, or centralized log aggregation. |
| **No executor-to-API health registration** | `executor-service/src/index.js:16` (`/internal/health` only) | Passive check only; no active pool registry or circuit breaker. |

---

## 5. Multi-Executor Architecture Proposal

To safely scale across multiple Ubuntu Server executor VMs:

1. **Public Edge:** Nginx/Caddy with TLS termination (`https://` / `wss://`), strict `Origin` checks, and connection rate limiting.
2. **Stateless API Tier (`server/` replicas):**
   - Authenticate users via institutional SSO/JWT (`req.user.id`).
   - Store rate limits, daily quotas, and active session metadata in **Redis**.
   - Route interactive WS sessions using a **Redis-backed executor registry** (heartbeat TTL + current active slot count) over mTLS or private WireGuard/VPC network.
3. **Batch Execution Tier:**
   - Replace direct HTTP dispatch to one executor with either:
     - **One BullMQ worker co-located per executor VM** pointing at its local `executor-service` (`http://127.0.0.1:6000`), pulling from shared authenticated Redis (`code-execution`), **or**
     - An internal load balancer routing `POST /internal/batch/execute` across healthy executor VMs.
   - Co-locating 1 worker per executor VM is simpler, eliminates a central HTTP hop, and isolates crashes cleanly.
4. **Per-Instance Orphan Reaping:**
   - Add `--label rce.executor_id=<instance-uuid>` in `sandboxRunner.js` so each executor only reaps its own dead containers.

---

## 6. Security Findings

| ID | Finding | Severity | Evidence | Status |
| :--- | :--- | :---: | :--- | :--- |
| **P5-01** | **WebSocket Missing `Origin` Validation (CSWSH risk)** | **High** | `server/src/index.js:206-210` (`new WebSocketServer` has no `verifyClient` / `Origin` check) | **Verified** |
| **P5-02** | **Blind Trust of `X-Forwarded-For` (Rate-Limit Bypass)** | **High** | `server/src/security.js:97-102` reads `req.headers['x-forwarded-for']` directly without Express `trust proxy` configuration | **Verified** |
| **P5-03** | **No Institutional User Authentication / Accountability** | **High** | `server/src/security.js:79-92` falls back to anonymous `rce_sid` cookie/token | **Verified** |
| **P5-04** | **Hardcoded `ws://localhost:5000` in Frontend** | **Medium** | `frontend/public/index.html:85` (`const WS_URL = 'ws://localhost:5000/ws/terminal';`) | **Verified** |
| **P5-05** | **Plaintext Internal Transport (HTTP/WS)** | **Medium** | `docker-compose.yml:49,69` (`ws://` / `http://`) — acceptable on single-host `internal: true` bridge, unsafe across public/shared VMs without WireGuard/mTLS | **Verified** |
| **P5-06** | **Shared Key Material if `SESSION_SECRET` Unset** | **Medium** | `server/src/security.js:12-18` derives session HMAC key from `EXECUTOR_AUTH_TOKEN` when `SESSION_SECRET` is omitted | **Verified** |
| **P5-07** | **No Global Orphan Scoping (`rce.executor_id`)** | **Medium** | `executor-service/src/sandboxRunner.js:51,105` | **Verified** |
| **P5-08** | **Unbounded `rateBuckets`/`quotaBuckets` Map Growth** | **Low** | `server/src/security.js:3-4` never evicts expired IP keys | **Verified** |

---

## 7. Deployment Prerequisites (Ubuntu Server)

- **OS & Runtime:** Ubuntu 22.04/24.04 LTS, Docker Engine + Compose v2, dedicated non-root ops user, firewall (`ufw`) allowing only `22/tcp` (restricted), `80/tcp`, and `443/tcp` publicly.
- **Reverse Proxy:** Nginx/Caddy terminating TLS (`https://` / `wss://`), forwarding `X-Forwarded-Proto` and `X-Real-IP`, with WebSocket `Upgrade` headers and read/send timeouts.
- **Redis Persistence & Recovery:** Enable AOF (`--appendonly yes`), encrypted volume backups, and `--requirepass` with `maxmemory-policy`.
- **Network Segmentation:** Keep Redis and `executor-service` on a private VPC/WireGuard network; block outbound egress from sandbox VMs and block cloud metadata (`169.254.169.254`).
- **Observability:** Structured JSON logs shipped to Loki/ELK, container metrics (`cAdvisor`/Prometheus), and alerts on host RAM, CPU, Redis memory, queue depth, and orphan count.

---

## 8. Required Code Changes (Ranked by Priority)

1. **P0:** Add `Origin` validation on `/ws/terminal` upgrade (`server/src/index.js`).
2. **P0:** Replace blind `X-Forwarded-For` parsing with configured `trust proxy` (`server/src/index.js`, `server/src/security.js`).
3. **P0:** Derive `WS_URL` dynamically from `window.location` (`ws:`/`wss:`) in `frontend/public/index.html`.
4. **P1:** Require distinct `SESSION_SECRET` (`>= 32` bytes) on startup (`server/src/security.js`).
5. **P1:** Move rate limiting and daily quotas to Redis (`INCR` + `EXPIRE`) with key TTL eviction.
6. **P1:** Add institutional SSO/JWT auth middleware populating `req.user.id`.
7. **P2:** Add `--label rce.executor_id=<uuid>` to `sandboxRunner.js` and Redis-based executor heartbeat registry for multi-VM routing.
8. **P2:** Add structured JSON logging and `/metrics` endpoint (internal only).

---

## 9. Readiness Classification

### Already Production-Ready (Single-Node)
- Single Docker authority (`executor-service/src/sandboxRunner.js`) with zero Docker access in `server/` and `workers/`.
- Mandatory `EXECUTOR_AUTH_TOKEN` (`>= 32` bytes) with constant-time `timingSafeEqual`.
- Sandbox isolation (`--user 1000:999`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--network none`, `--memory 256m --memory-swap 256m`, `--cpus 0.5`, `--pids-limit 64`, bounded `tmpfs` for `/tmp`, `/var/tmp`, `/home/judge0`, `/run/lock`, and `--ulimit fsize/nofile`).
- Authenticated, non-host-published Redis (`--requirepass` on `rce-internal`).
- Authoritative server-side monotonic timing instrumentation (`acceptedAt`, `startedAt`, `executionStartedAt`, `completedAt`).
- Batch job IDOR protection (`ownerId` + constant-time session check).

### Must NOT Be Deployed Publicly Yet
- Public multi-replica `server/` deployment (blocked by in-memory rate limits and missing WS `Origin` / `trust proxy` hardening).
- Multi-executor deployment across multiple VMs (blocked by single `EXECUTOR_WS_URL`/`EXECUTOR_HTTP_URL`, plaintext internal transport, and global `rce.managed=true` reaping).
- Unauthenticated public internet access (no institutional SSO/JWT yet).
