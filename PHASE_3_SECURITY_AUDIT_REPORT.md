# Phase 3 — Independent Production Security Audit Report

**Project:** Online Compiler & RCE Engine (`C:\Users\lakshman\Desktop\compiler`)  
**Audit Mode:** Read-Only Evidence-Based Security Audit (no application files modified)  
**Date:** 2026-12-18

---

## 1. Executive Summary

The Phase 2.5 migration successfully isolated all Docker daemon access into `executor-service/` and stripped Docker socket and CLI access from `server/` and `workers/`. Core sandbox controls (`--network none`, `--user 1000:999`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--memory 256m`, `--memory-swap 256m`, `--cpus 0.5`, `--pids-limit 64`, `--tmpfs`, `--ulimit`) are consistently applied through a single `sandboxRunner.js` module.

However, **6 security and reliability gaps** must be remediated before production deployment with untrusted institutional students:
1. **Critical:** Hardcoded fallback `EXECUTOR_AUTH_TOKEN` (`'dev-internal-executor-secret-change-me'`) in all services and `docker-compose.yml`.
2. **High:** Unbounded writable directories (`/var/tmp`, `/home/judge0`) backed by host overlayfs (~1 TB visible) allowing multi-file disk exhaustion despite `--ulimit fsize=10485760`.
3. **High:** Unauthenticated `GET /api/status/:jobId` allows any caller who guesses/obtains a UUID to read another user's batch output, and `workers/src/executor.js` lacks an HTTP request timeout.
4. **Medium:** `docker-compose.yml` publishes Redis (`6379:6379`) to the host without authentication (`requirepass`).
5. **Medium:** In-memory rate limiting/quotas (`server/src/security.js`) and global `reapOrphanedContainers()` block safe multi-replica horizontal scaling.
6. **Low / Unverified:** Full containerized `docker compose up` stack could not be started/verified due to Docker Hub pull stalls on this network; only `docker compose config --quiet` and the Windows-host + Redis workflow were verified.

---

## 2. Findings Classified by Severity

### Critical

#### [CRIT-01] Hardcoded Fallback `EXECUTOR_AUTH_TOKEN` in Production Codepaths
- **Status:** **Verified**
- **Evidence:**
  - `executor-service/src/auth.js:3`: `const EXECUTOR_AUTH_TOKEN = process.env.EXECUTOR_AUTH_TOKEN || 'dev-internal-executor-secret-change-me';`
  - `server/src/interactive.js:6`: `const EXECUTOR_AUTH_TOKEN = process.env.EXECUTOR_AUTH_TOKEN || 'dev-internal-executor-secret-change-me';`
  - `workers/src/executor.js:5`: `const EXECUTOR_AUTH_TOKEN = process.env.EXECUTOR_AUTH_TOKEN || 'dev-internal-executor-secret-change-me';`
  - `docker-compose.yml:27, 48, 67`: `${EXECUTOR_AUTH_TOKEN:-dev-internal-executor-secret-change-me}`
- **Impact:** If `EXECUTOR_AUTH_TOKEN` is omitted in deployment, anyone able to reach port `6000` can authenticate with the publicly known default secret and execute arbitrary sandboxed containers.
- **Recommended Fix:** Remove all fallback strings. Fail fast (`process.exit(1)`) on startup in `executor-service`, `server`, and `workers` if `EXECUTOR_AUTH_TOKEN` is unset or shorter than 32 bytes.

---

### High

#### [HIGH-01] Unbounded Writable Directories (`/var/tmp`, `/home/judge0`) Outside `--tmpfs`
- **Status:** **Verified** (via live sandbox probe `phase3_audit_probes.mjs`)
- **Evidence:**
  - `executor-service/src/sandboxRunner.js:44-74`: Mounts `--tmpfs /tmp:rw,exec,nosuid,nodev,size=64m`, but `/var/tmp` and `/home/judge0` are not covered by `tmpfs` and rootfs is not `--read-only`.
  - Live probe output:
    ```text
    / writable= False
    /tmp writable= True
    /var/tmp writable= True
    /dev/shm writable= True
    /home/judge0 writable= True
    /code writable= False
    VARTMP_USAGE: usage(total=1081101176832, used=16327208960, free=1009781612544)
    ```
- **Impact:** Although `--ulimit fsize=10485760` caps a *single* file at 10 MB, a malicious student can write many 9 MB files into `/var/tmp` or `/home/judge0` on the host overlayfs, exhausting host disk storage.
- **Recommended Fix:** Add `--tmpfs /var/tmp:rw,noexec,nosuid,nodev,size=16m` and `--tmpfs /home/judge0:rw,noexec,nosuid,nodev,size=16m`, and/or configure Docker storage driver quotas (`--storage-opt size=128m` where supported by the backing filesystem).

#### [HIGH-02] No Ownership Check on Batch `GET /api/status/:jobId` (IDOR)
- **Status:** **Verified** (by code inspection)
- **Evidence:**
  - `server/src/index.js:128-163`: `app.get('/api/status/:jobId', ...)` validates UUID format (`isUuid(jobId)`), then fetches and returns `job.returnvalue` (`stdout`, `stderr`) without verifying that the caller submitted `jobId`.
- **Impact:** Any user who obtains or observes a `jobId` can read another student's source-code execution output.
- **Recommended Fix:** Store an `ownerId` (from authenticated user or signed HTTP-only cookie/header) in BullMQ job data on `POST /api/execute`, and verify `job.data.ownerId === reqOwnerId` in `GET /api/status/:jobId` (returning `403`/`404` on mismatch).

#### [HIGH-03] Missing HTTP Request Timeout in `workers/src/executor.js`
- **Status:** **Verified** (by code inspection)
- **Evidence:**
  - `workers/src/executor.js:13-48`: `transport.request(...)` has no `timeout` option or `req.setTimeout(...)` handler.
- **Impact:** If `executor-service` hangs or drops packets mid-request, the BullMQ worker slot remains blocked indefinitely and the job stays `active` until BullMQ lock expiration.
- **Recommended Fix:** Set `timeout: 25000` on `transport.request` and abort/reject on `'timeout'`, plus configure BullMQ `attempts: 1` (do not blindly retry timed-out untrusted code) and `lockDuration`.

---

### Medium

#### [MED-01] Redis Published to Host (`6379:6379`) Without Authentication in `docker-compose.yml`
- **Status:** **Verified**
- **Evidence:** `docker-compose.yml:2-13` exposes `6379:6379` on the host with no `--requirepass` / `REDIS_PASSWORD`.
- **Impact:** Local/network processes that can reach host port `6379` can inspect or inject BullMQ jobs into `code-execution`.
- **Recommended Fix:** Remove `ports: ["6379:6379"]` in production Compose (keep Redis on `rce-internal` only) and enable `REDIS_PASSWORD` (`--requirepass`).

#### [MED-02] In-Memory Rate Limiting & Global Orphan Reaper Prevent Safe Horizontal Scaling
- **Status:** **Verified** (by code inspection)
- **Evidence:**
  - `server/src/security.js:1-2`: `rateBuckets = new Map()`, `quotaBuckets = new Map()` are process-local.
  - `executor-service/src/sandboxRunner.js:98-106`: `reapOrphanedContainers()` filters `label=rce.managed=true` globally across the Docker daemon.
- **Impact:**
  1. Multiple `server` replicas do not share rate-limit/quota state, multiplying limits by replica count.
  2. If two `executor-service` instances share one Docker daemon, restarting one instance will kill active student containers owned by the other instance.
- **Recommended Fix:** Move rate-limit/quota counters to Redis (`INCR` + `EXPIRE`), and tag containers with `--label rce.executor_id=<instance-uuid>` so each executor only reaps its own orphaned containers.

#### [MED-03] WebSocket Backpressure Not Checked on `clientWs.send` / `upstream.send`
- **Status:** **Verified** (by code inspection)
- **Evidence:** `server/src/interactive.js:148` calls `clientWs.send(text)` without inspecting `clientWs.bufferedAmount` or pausing `upstream` on slow clients.
- **Impact:** A slow or stalled browser client receiving up to `256 KB` bursts across 100 concurrent connections can buffer frames in `server` memory.
- **Recommended Fix:** Check `clientWs.bufferedAmount > MAX_BUFFERED_BYTES` (e.g., `512 KB`) and close slow/stalled client sockets cleanly.

---

### Low / Verification Status

#### [LOW-01] `docker-compose.yml` Full-Stack Runtime Unverified
- **Status:** **Unverified** (Environment limitation)
- **Evidence:** `docker compose config --quiet` passed (`exit=0`), and Compose `rce-internal` (`internal: true`), `rce-public`, no `ports:` on `executor-service`, and single `docker.sock` mount were verified by inspection. However, full `docker compose up --build` could not be verified because `node:20-alpine` image pulls stalled on this network.

---

## 3. Audit Checklist Summary by Domain

| Domain | Verification Result | Notes |
| :--- | :--- | :--- |
| **1. Docker Isolation** | **Verified** | Only `executor-service/src/sandboxRunner.js` spawns `docker`; `server/` and `workers/` have zero `child_process`/`docker` usage. Fixed allowlist in `languages.js`. |
| **2. Internal Authentication** | **Verified (Gap Found)** | Constant-time `crypto.timingSafeEqual` with length-safe dummy compare works (`401` on bad/missing token), but fallback secret `dev-internal-executor-secret-change-me` must be removed. |
| **3. Interactive Session Security** | **Verified** | Server generates `sessionId` (`randomUUID`) & `ownerId` (`randomBytes(16)`). Spoofed `ownerId` rejected (`Session ownership mismatch`). |
| **4. Batch Execution Security** | **Partially Verified** | Worker has zero Docker access; `jobId` UUID validated. Missing owner check on `/api/status/:jobId` and missing HTTP timeout in `workers/src/executor.js`. |
| **5. Sandbox Restrictions** | **Partially Verified** | `--user 1000:999`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--network none`, `--memory 256m`, `--memory-swap 256m`, `--cpus 0.5`, `--pids-limit 64`, `--tmpfs /tmp` verified. `/var/tmp` & `/home/judge0` writable on overlayfs. |
| **6. Docker Compose** | **Partially Verified** | Config syntax (`exit=0`) and network/socket isolation verified by inspection; full multi-container Compose startup unverified due to image pull stall. |
| **7. Scaling & Reliability** | **Verified** | In-memory rate limits, global orphan reaper, and `workers/src/executor.js` missing timeout block multi-instance scaling. |

---

## 4. Prioritized Remediation Plan & Validation Tests

| Priority | Action | Exact Validation Test |
| :--- | :--- | :--- |
| **P0 (Critical)** | Remove fallback `EXECUTOR_AUTH_TOKEN` in `auth.js`, `interactive.js`, `executor.js`, `docker-compose.yml`; fail fast if missing. | Start `executor-service` without `EXECUTOR_AUTH_TOKEN` -> assert non-zero exit; send request with wrong token -> assert `HTTP 401` / `WS 401`. |
| **P1 (High)** | Add `--tmpfs /var/tmp:rw,noexec,nosuid,nodev,size=16m` and `--tmpfs /home/judge0:rw,noexec,nosuid,nodev,size=16m` in `sandboxRunner.js`. | Run Python script writing `>16 MB` across multiple 5 MB files in `/var/tmp` and `/home/judge0` -> assert `ENOSPC` / `OSError`. |
| **P1 (High)** | Bind `ownerId` to BullMQ batch jobs and enforce ownership check on `GET /api/status/:jobId`. | Submit job as Client A, poll `/api/status/:jobId` as Client B -> assert `403` or `404`. |
| **P1 (High)** | Add `timeout: 25000` to `http.request` in `workers/src/executor.js`. | Point `workers` at a mock hanging HTTP endpoint -> assert job fails cleanly within 25s instead of hanging. |
| **P2 (Medium)** | Remove `6379:6379` host port in prod Compose & add Redis `requirepass`; move rate limits to Redis; scope `rce.executor_id` label. | Run 2 `server` replicas sharing Redis -> assert 31st request returns `429`; restart 1 executor -> assert 2nd executor's containers survive. |
| **P2 (Medium)** | Add `clientWs.bufferedAmount` backpressure check in `server/src/interactive.js`. | Simulate slow WS consumer receiving 256 KB flood -> assert server disconnects stalled client without memory growth. |
