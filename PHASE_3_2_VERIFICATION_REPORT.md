# Phase 3.2 — Final Security Verification Report

**Project:** Online Compiler & RCE Engine (`C:\Users\lakshman\Desktop\compiler`)  
**Date:** 2026-12-18  
**Environment Verified:** Full Production Docker Compose Stack (`rce-frontend`, `rce-server`, `rce-workers`, `rce-redis`, `rce-executor-service`)

---

## 1. Tests Executed & Actual Results

### Full Regression Suite (Executed Against Live Production Compose Stack)
| # | Test | Status | Actual Observed Result |
| :--- | :--- | :--- | :--- |
| 0 | Compose `/health` & Frontend (`5173`) | **PASS** | `{"status":"ok","redis":"connected"}`, `HTTP 200` |
| 1 | All 5 languages (interactive) | **PASS** | `py=266ms, c=420ms, cpp=715ms, java=2652ms, js=315ms` |
| 2 | Interactive `stdin`/`stdout` | **PASS** | `1:OUT abc` |
| 3 | `EOF` handling | **PASS** | `EOF 0` |
| 4 | `Stop` button | **PASS** | `exit=130` |
| 5 | Compiler error (`gcc`) | **PASS** | `exit=1` |
| 6 | Runtime error (`python`) | **PASS** | `exit=1` (`ZeroDivisionError`) |
| 7 | Infinite-loop timeout (batch 15s) | **PASS** | `timedOut=true, exit=124` |
| 8 | Memory limit (`--memory 256m --memory-swap 256m`) | **PASS** | `exit=137` (OOM-killed) |
| 9 | PID limit (`--pids-limit 64`) | **PASS** | `PID_BLOCKED BlockingIOError` |
| 10 | Network isolation (`--network none`) | **PASS** | `NET_BLOCKED` |
| 11 | Output limit (`256 KB`) | **PASS** | `exit=137` |
| 12 | Batch execution | **PASS** | `exit=0` |
| 13 | Batch ownership (IDOR) | **PASS** | `unauth_status=403` |
| 14 | 5 concurrent interactive executions | **PASS** | `5/5` passed |
| 15 | 5 concurrent batch executions | **PASS** | `5/5` passed |
| 16 | Container cleanup | **PASS** | `Orphans: 0` |

---

## 2. Writable Filesystem Audit

Live container walk (`phase3_2_fs_audit.mjs`) inside `judge0/judge0:1.13.1-extra` as `uid=1000(judge0)` verified:

| Path | Backing FS | Mount Options / Size | Writable by `1000:999`? | Notes |
| :--- | :--- | :--- | :--- | :--- |
| `/` | `overlay` | `rw` (root-owned) | **No** (`False`) | Non-root user cannot write to rootfs |
| `/code` | `overlay` | `docker cp` target (root-owned) | **No** (`False`) | Read-only to `1000:999` |
| `/tmp` | `tmpfs` | `rw,nosuid,nodev,size=65536k` (`64 MB`) | **Yes** (`True`) | `exec` preserved for compiled C/C++ (`/tmp/a.out`) and Java |
| `/var/tmp` | `tmpfs` | `rw,nosuid,nodev,noexec,size=16384k` (`16 MB`) | **Yes** (`True`) | Bounded; `noexec` enforced |
| `/home/judge0` | `tmpfs` | `rw,nosuid,nodev,noexec,size=16384k,mode=755` (`16 MB`) | **No** (`False` — root-owned `mode=755`) | Bounded & non-writable by `1000:999` |
| `/dev/shm` | `tmpfs` | `rw,nosuid,nodev,noexec,size=65536k` (`64 MB`) | **Yes** (`True`) | Bounded; `noexec` enforced |
| `/run/lock` | `tmpfs` | Added `--tmpfs /run/lock:rw,noexec,nosuid,nodev,size=4m` | **Yes** (`4 MB` cap) | Closed last `overlay`-backed writable directory |
| `/dev/mqueue` | `mqueue` | Kernel `RLIMIT_MSGQUEUE` / `queues_max` | **Yes** | POSIX message queue pseudo-fs (bounded by kernel limits) |

---

## 3. Anonymous Session Security Findings

- **Signing Secret (`server/src/security.js`):** No hardcoded fallback remains. If `SESSION_SECRET` (`>= 32` bytes) is not explicitly set, `getSessionSecret()` derives an HMAC key from the mandatory `EXECUTOR_AUTH_TOKEN` (`>= 32` bytes).
- **Token Structure & Validation:** `ownerId.expMs.hmacSha256` with `24h` TTL (`SESSION_TTL_MS`), strict regex format checks, expiration check (`Date.now() > expMs`), and constant-time signature verification (`crypto.timingSafeEqual`).
- **Cookie Flags (`server/src/index.js`):** Sets `HttpOnly; SameSite=Lax; Path=/; Max-Age=86400`, and now dynamically appends `; Secure` when `req.secure || req.headers['x-forwarded-proto'] === 'https'`.
- **Limitations of Anonymous Sessions:**
  1. Anonymous `rce_sid` cookies/tokens provide per-browser-session isolation against IDOR, **not** user identity or accountability. Clearing cookies or switching browsers issues a new `ownerId` and resets per-session quotas (rate limits remain IP-scoped until institutional SSO/JWT populates `req.user.id`).
  2. If `SESSION_SECRET` is omitted, session signing shares root key material with `EXECUTOR_AUTH_TOKEN`; production deployments should set a distinct `SESSION_SECRET`.

---

## 4. WebSocket Backpressure Measurements

- **Slow Consumer Test (`phase3_2_backpressure.mjs`):**
  - Paused client TCP socket (`ws._socket.pause()`) for `2.5s` while Python emitted `2000 x 2048 B` lines.
  - **Observed result:** `{ reason: 'exit', exitCode: 137, receivedBytes: 207443 }` — `executor-service` enforced the `256 KB` output cap and killed the container before `clientWs.bufferedAmount` could approach the `512 KB` gateway threshold (`Orphans: 0`).
- **Normal Interactive Input Test (post-backpressure):**
  - `{ exitCode: 0, stdout: 'Prompt:ECHO backpressure_ok' }` — interactive prompts and `stdin` functioned normally.

---

## 5. Compose Runtime Verification Status

Full production `docker compose build` and `docker compose up -d --force-recreate` **succeeded**:

```text
NAMES                  PORTS                                         STATUS
rce-frontend           0.0.0.0:5173->5173/tcp, [::]:5173/tcp   Up
rce-server             0.0.0.0:5000->5000/tcp, [::]:5000->5000/tcp   Up
rce-workers                                                          Up
rce-redis              6379/tcp                                      Up (healthy)
rce-executor-service   6000/tcp                                      Up
```

- **Verified:** Only `rce-executor-service` mounts `/var/run/docker.sock`; port `6000` is NOT published to the host; `rce-redis` has NO public host port and enforces `--requirepass`; `rce-server`, `rce-workers`, `rce-executor-service`, and `rce-redis` communicate over `rce-internal` (`internal: true`); all 15 regression checks passed against this containerized stack.

---

## 6. Remaining Security Gaps

1. **In-Memory Rate Limits & Quotas (`server/src/security.js`):** Single-instance only; horizontal scaling of `server` requires Redis-backed counters.
2. **Global Orphan Reaper (`executor-service/src/sandboxRunner.js`):** `reapOrphanedContainers()` filters `label=rce.managed=true` globally; multiple `executor-service` replicas sharing one Docker daemon require per-instance `rce.executor_id` labels.
3. **No Institutional Authentication Yet:** `req.user.id` hook is ready, but students are not yet authenticated via SSO/JWT.
4. **Shared Host Docker Daemon:** `executor-service` still uses the host Docker daemon (`seccomp=builtin`, no AppArmor on Docker Desktop LinuxKit); high-security multi-tenant production should run workers on dedicated VMs or gVisor/Firecracker.

---

## 7. Explicit Deployment Readiness Decision

**Status: READY FOR CONTROLLED INSTITUTIONAL / STAGING DEPLOYMENT (Single-Node, Behind HTTPS Reverse Proxy); NOT YET READY FOR MULTI-REPLICA PUBLIC INTERNET PRODUCTION.**

- **Why:** Single-node Docker isolation, internal service auth, Redis auth, disk/memory/CPU/PID/network/output caps, batch IDOR protection, and full containerized Compose orchestration are all verified end-to-end.
- **Required before public multi-node production:** Add HTTPS TLS termination (Nginx/Caddy), institutional SSO/JWT (`req.user.id`), distinct `SESSION_SECRET`, Redis-backed rate limiting, and per-instance `rce.executor_id` orphan reaping.
