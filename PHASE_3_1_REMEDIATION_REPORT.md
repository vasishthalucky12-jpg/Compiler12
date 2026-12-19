# Phase 3.1 — Security Remediation Report

**Project:** Online Compiler & RCE Engine (`C:\Users\lakshman\Desktop\compiler`)  
**Date:** 2026-12-18  
**Architecture Preserved:** Single Docker Authority (`executor-service`), Docker-free `server/` and `workers/`.

---

## 1. Findings Addressed

| Finding | Priority | Status | Summary |
| :--- | :--- | :--- | :--- |
| **CRIT-01** | **P0** | **Remediated & Verified** | Removed all hardcoded `EXECUTOR_AUTH_TOKEN` fallbacks; enforced `>= 32` byte mandatory token on startup; added `.env.example` (`.env` gitignored). |
| **HIGH-01** | **P1** | **Remediated & Verified** | Added `--tmpfs /var/tmp:rw,noexec,nosuid,nodev,size=16m` and `--tmpfs /home/judge0:rw,noexec,nosuid,nodev,size=16m` alongside `/tmp:rw,exec,nosuid,nodev,size=64m`. |
| **HIGH-02** | **P1** | **Remediated & Verified** | Added HMAC-SHA256 signed server-issued session identity (`rce_sid` cookie + `x-rce-session` header), stored `ownerId` in BullMQ job data, and enforced constant-time ownership verification on `GET /api/status/:jobId`. |
| **HIGH-03** | **P1** | **Remediated & Verified** | Added `EXECUTOR_HTTP_TIMEOUT_MS` (default `25000 ms`) with `req.destroy()`, abort/incomplete-response handling, and `attempts: 1` on BullMQ jobs. |
| **MED-01** | **P2** | **Remediated & Verified** | Removed host-published `6379:6379` from production `docker-compose.yml`, enabled `--requirepass`, created `docker-compose.dev.yml` for local loopback dev, and updated `IORedis` clients. |
| **MED-03** | **P2** | **Implemented (Partially Tested)** | Added `MAX_WS_BUFFERED_BYTES` (`512 KB`) backpressure checks on both `clientWs` and `execWs` in `server/src/interactive.js`. |

---

## 2. Exact Files Modified & Created

- **Created:**
  - [.env.example](file:///c:/Users/lakshman/Desktop/compiler/.env.example) — Placeholder environment variables (no real secrets).
  - [docker-compose.dev.yml](file:///c:/Users/lakshman/Desktop/compiler/docker-compose.dev.yml) — Local Windows host development override binding authenticated Redis to `127.0.0.1:6379`.
- **Modified:**
  - [executor-service/src/auth.js](file:///c:/Users/lakshman/Desktop/compiler/executor-service/src/auth.js)
  - [executor-service/src/sandboxRunner.js](file:///c:/Users/lakshman/Desktop/compiler/executor-service/src/sandboxRunner.js)
  - [server/src/security.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/security.js)
  - [server/src/index.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/index.js)
  - [server/src/interactive.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/interactive.js)
  - [workers/src/executor.js](file:///c:/Users/lakshman/Desktop/compiler/workers/src/executor.js)
  - [workers/src/worker.js](file:///c:/Users/lakshman/Desktop/compiler/workers/src/worker.js)
  - [docker-compose.yml](file:///c:/Users/lakshman/Desktop/compiler/docker-compose.yml)

*(Backups saved in conversation scratch `backups_phase3_1/`.)*

---

## 3. Technical Explanation of Each Fix

1. **P0 Mandatory Authentication (`auth.js`, `interactive.js`, `executor.js`, `docker-compose.yml`):**
   - Removed `'dev-internal-executor-secret-change-me'` from all JS modules and Compose templates.
   - Added startup validation (`!EXECUTOR_AUTH_TOKEN || Buffer.byteLength(EXECUTOR_AUTH_TOKEN, 'utf8') < 32` → `process.exit(1)`).
   - Compose now uses `${EXECUTOR_AUTH_TOKEN:?EXECUTOR_AUTH_TOKEN must be set}` and `${REDIS_PASSWORD:?REDIS_PASSWORD must be set}`.
2. **P1 Container Disk Exhaustion (`sandboxRunner.js`):**
   - Kept `/tmp` as `rw,exec,nosuid,nodev,size=64m` so compiled C/C++ binaries (`/tmp/a.out`) and Java classfiles execute.
   - Mounted `--tmpfs /var/tmp:rw,noexec,nosuid,nodev,size=16m` and `--tmpfs /home/judge0:rw,noexec,nosuid,nodev,size=16m` so multi-file writes cannot spill onto the host's ~1 TB overlayfs.
   - *Limitation:* `--read-only` rootfs remains incompatible with `docker cp <hostDir> <cid>:/code` (Docker daemon rejects `docker cp` onto a read-only rootfs); mitigated by non-root `1000:999` (`/` and `/code` are not writable), `tmpfs` bounds, and `--ulimit fsize=10485760`.
3. **P1 Batch Execution IDOR (`server/src/security.js`, `server/src/index.js`):**
   - `resolveBatchOwner(req)` checks `req.user.id` (for future institutional SSO/JWT) or verifies an HMAC-SHA256 signed `rce_sid` cookie / `x-rce-session` header (`ownerId.expMs.hmac`).
   - `POST /api/execute` ignores any client-supplied `ownerId`, issues a signed session if none exists, stores `ownerId` in BullMQ job data, and sets `attempts: 1`.
   - `GET /api/status/:jobId` requires a valid session and performs constant-time comparison (`timingSafeMatch(caller.ownerId, job.data.ownerId)`), returning `HTTP 403` on missing, invalid, or mismatched sessions.
4. **P1 Worker-to-Executor HTTP Timeout (`workers/src/executor.js`):**
   - Added `EXECUTOR_HTTP_TIMEOUT_MS` (default `25000`) with `req.setTimeout()`, `req.destroy()`, `'aborted'` handling, and `res.complete` + `JSON.parse` validation.
5. **P2 Redis Security (`docker-compose.yml`, `docker-compose.dev.yml`, `index.js`, `worker.js`):**
   - Production `docker-compose.yml` removes `ports: ["6379:6379"]`, runs `redis-server --requirepass "$REDIS_PASSWORD"`, and keeps Redis on `rce-internal` only.
   - `docker-compose.dev.yml` attaches `redis` to `rce-public` and binds `127.0.0.1:6379:6379` for Windows host development.
6. **P2 WebSocket Backpressure (`server/src/interactive.js`):**
   - Checks `clientWs.bufferedAmount > MAX_WS_BUFFERED_BYTES` (`512 KB`) and `execWs.bufferedAmount > MAX_WS_BUFFERED_BYTES`, closing stalled connections (`1008`) and triggering `closeExecSocket()` so `executor-service` destroys the container.

---

## 4. Tests Executed & Actual Results

| Test | Status | Actual Observed Output |
| :--- | :--- | :--- |
| **P0 Fail-Fast Startup (no token)** | **PASS** | `executor-service`, `server`, and `workers` all exited `1` with `FATAL: EXECUTOR_AUTH_TOKEN must be set and at least 32 bytes long.` |
| **P0 Internal Auth (valid / bad / missing)** | **PASS** | `valid=200, bad=401, none=401` |
| **P1 Multi-File Disk Exhaustion** | **PASS** | `/var/tmp BLOCKED 28` (`ENOSPC`), `/home/judge0 BLOCKED 13` (`EACCES`) |
| **P1 All 5 Languages Compile & Execute** | **PASS** | `py=237ms, c=245ms, cpp=580ms, java=3291ms, js=280ms` |
| **P1 Batch IDOR Protection** | **PASS** | Client A `200` (`SECRET_A`), Client B `403`, No session `403`, Forged token `403` |
| **P1 Worker-to-Executor HTTP Timeout** | **PASS** | Mock hanging server rejected with `timed out` in `1590ms` (`EXECUTOR_HTTP_TIMEOUT_MS=1500`) |
| **P2 Redis Auth** | **PASS** | Unauthenticated `ping()` rejected (`NOAUTH`), authenticated `ping()` returned `PONG` |
| **Phase 2.5 Regression (stdin, EOF, Stop, 5 concurrent)** | **PASS** | `inter=0, eof=0, stop=130, conc=5/5`, `Orphaned containers: 0` |
| **Compose Config Validation** | **PASS** | Both `docker compose config --quiet` and `docker compose -f docker-compose.yml -f docker-compose.dev.yml config --quiet` exited `0` |

---

## 5. Tests Not Executed / Remaining Limitations

1. **Slow-Consumer WebSocket Backpressure Simulation:** `MAX_WS_BUFFERED_BYTES` enforcement is implemented in `server/src/interactive.js`, but a TCP-throttled slow-browser simulation was not executed.
2. **Full Multi-Container Compose Runtime:** `docker compose up --build` for `executor-service`, `server`, `workers`, and `frontend` could not be run because Docker Hub pulls for `node:20-alpine` stalled on this network.
3. **Remaining Multi-Instance Limitations (from Phase 3 Audit):**
   - Rate-limit/quota buckets (`server/src/security.js`) remain in-memory (single-API-instance scope).
   - `reapOrphanedContainers()` still filters `label=rce.managed=true` globally rather than per-executor instance ID.
   - `frontend/public/index.html` uses WebSocket `/ws/terminal` for interactive execution; batch API clients use `rce_sid` cookie or `x-rce-session` header.
