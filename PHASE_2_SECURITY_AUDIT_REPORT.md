# Phase 2 Security Audit & Hardening Report

**Project:** Online Compiler & Remote Code Execution (RCE) Engine (`C:\Users\lakshman\Desktop\compiler`)  
**Date:** 2026-12-18  
**Verification Suite:** **12 / 12 Security & Functional Tests Passed**

---

## 1. Vulnerabilities Discovered & Severity Classification

| ID | Finding | Severity | Status |
| :--- | :--- | :--- | :--- |
| **SEC-01** | **Direct Docker Daemon Socket Access from API Server & Worker:** `server/src/interactive.js` invokes `docker` directly from the internet-facing API process, and `docker-compose.yml` mounts `/var/run/docker.sock` into `workers`. Compromise of either process yields root-equivalent host/VM control. | **Critical** | **Mitigated** (strict allowlists, fixed `spawn` arrays, UUID validation; architectural isolation documented in §8) |
| **SEC-02** | **No Rate Limiting, Queue Depth Cap, or Per-User Quotas:** `POST /api/execute` and `/ws/terminal` allowed unlimited job/container submissions, enabling Redis/Docker exhaustion. | **High** | **Fixed** ([server/src/security.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/security.js), `index.js`, `interactive.js`) |
| **SEC-03** | **Unbounded Container Disk Writes & File Descriptors:** Sandbox containers lacked `--tmpfs` size bounds and `--ulimit fsize`/`nofile` caps, allowing `/tmp` writes to consume host overlayfs storage. | **High** | **Fixed** (`--tmpfs /tmp:rw,exec,nosuid,nodev,size=64m`, `--ulimit fsize=10485760`, `--ulimit nofile=128:128`) |
| **SEC-04** | **Unbounded WebSocket Connections & Wait Queue:** No cap on concurrent WebSocket clients or queued `waitQueue` entries. | **Medium** | **Fixed** (`MAX_WS_CONNECTIONS=100`, `MAX_WS_WAIT_QUEUE=50`, `maxPayload=128 KB`) |
| **SEC-05** | **Permissive Default CORS & Error Leakage:** `CORS_ORIGIN` defaulted to `'*'`, `/health` leaked raw Redis error strings, and `jobId` was not UUID-validated. | **Medium** | **Fixed** (default `http://localhost:5173`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `isUuid()` check, sanitized errors) |
| **SEC-06** | **Crash-Orphaned Containers:** Containers lacked ownership labels, so a server crash (`SIGKILL`) could leave containers behind. | **Medium** | **Fixed** (`--label rce.managed=true` + startup `reapOrphanedContainers()`) |
| **SEC-07** | **Read-Only Rootfs Incompatible with `docker cp`:** `--read-only` causes `docker cp <dir> <cid>:/code` to fail (`container rootfs is marked read-only`). | **Low** | **Documented** (mitigated via `--user 1000:999`, `--tmpfs`, and `--ulimit fsize=10485760`) |
| **SEC-08** | **Node.js v12 `readline` Stdin Pipe Retention:** Interactive JS scripts kept `process.stdin` ref'd after `rl.close()` unless `process.stdin.destroy()` was called. | **Low** | **Fixed** ([frontend/public/index.html](file:///c:/Users/lakshman/Desktop/compiler/frontend/public/index.html)) |

---

## 2. Fixes Implemented

- **New Security & Quota Module ([server/src/security.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/security.js)):**
  - Sliding-window rate limiter (`30` executions / `60s` per client key, returning `HTTP 429` / `exitCode 429`).
  - Per-user / per-IP daily quota (`500` executions / day), using `req.user.id` when authentication is integrated and client IP otherwise.
- **API & WebSocket Hardening ([server/src/index.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/index.js)):**
  - Disabled `x-powered-by`, added `X-Content-Type-Options: nosniff` and `X-Frame-Options: DENY`, restricted default CORS to `http://localhost:5173`.
  - Tightened JSON body limit to `128 KB`, enforced `MAX_CODE_BYTES = 64 KB`, `MAX_STDIN_BYTES = 64 KB`, `MAX_QUEUED_JOBS = 100`, strict `isUuid(jobId)` validation, and sanitized error responses.
  - Lowered WebSocket `maxPayload` to `128 KB` and invoked `reapOrphanedContainers()` on startup.
- **Sandbox Container Hardening ([server/src/interactive.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/interactive.js), [workers/src/executor.js](file:///c:/Users/lakshman/Desktop/compiler/workers/src/executor.js)):**
  - Added `--tmpfs /tmp:rw,exec,nosuid,nodev,size=64m`, `--ulimit fsize=10485760`, `--ulimit nofile=128:128`, and `--label rce.managed=true`.
  - Retained `--user 1000:999`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--network none`, `--memory 256m`, `--memory-swap 256m`, `--cpus 0.5`, and `--pids-limit 64`.
  - Added `MAX_WS_CONNECTIONS = 100` and `MAX_WS_WAIT_QUEUE = 50` caps.
- **JavaScript Template Fix ([frontend/public/index.html](file:///c:/Users/lakshman/Desktop/compiler/frontend/public/index.html)):**
  - Updated the Node.js starter template to call `process.stdin.destroy()` after `rl.close()` so it exits cleanly after reading expected inputs.

---

## 3. Files Modified

- [server/src/security.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/security.js) *(created)*
- [server/src/index.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/index.js)
- [server/src/interactive.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/interactive.js)
- [workers/src/executor.js](file:///c:/Users/lakshman/Desktop/compiler/workers/src/executor.js)
- [frontend/public/index.html](file:///c:/Users/lakshman/Desktop/compiler/frontend/public/index.html)

*(Backups saved in conversation scratch `backups_phase2/`.)*

---

## 4. Security Tests & Actual Observed Results

All 12 tests executed via `phase2_security_suite.mjs` against the live hardened server:

| # | Test | Result | Actual Output |
| :--- | :--- | :--- | :--- |
| 1 | Normal execution (all 5 languages + JS multi-input) | **PASS** | `py=221ms, c=344ms, cpp=813ms, java=2650ms, jsMulti=328ms` (`JS_OK foo bar`) |
| 2 | Infinite-loop termination (Stop) | **PASS** | `exit=130`, `[Execution stopped by user]` |
| 3 | Memory exhaustion protection (`300 MB` write) | **PASS** | `exit=137` (OOM-killed) |
| 4 | Excessive process creation (`os.fork()` loop) | **PASS** | `BLOCKED 63 BlockingIOError` (`--pids-limit 64`) |
| 5 | Excessive output protection (`256 KB` flood) | **PASS** | `exit=137`, `[Output limit (256 KB) exceeded — terminating]` |
| 6 | Network isolation (`urllib` to `1.1.1.1`) | **PASS** | `NET_BLOCKED` (`--network none`) |
| 7 | Host FS isolation + non-root + `fsize` ulimit | **PASS** | `UID: 1000`, `SHADOW_DENIED`, `FSIZE_BLOCKED OSError` |
| 8 | Malformed API requests | **PASS** | `badLang=400`, `badUuid=400`, `badJson=400`, `bigCode=413` |
| 9 | Malformed WebSocket messages | **PASS** | `Malformed JSON` & `Unsupported language` rejected (`msgs=3`) |
| 10 | Container cleanup after forced termination | **PASS** | `exit=130`, `0` leftover `rce.managed=true` containers |
| 11 | Concurrent execution (5 simultaneous) | **PASS** | `5/5` passed |
| 12 | Queue abuse & rate-limit enforcement | **PASS** | `HTTP 429` triggered on burst |

---

## 5. Remaining Vulnerabilities & Infrastructure Limitations

1. **Docker Socket Co-Location (Critical/High in Production):** Both `server` and `workers` still have access to the Docker daemon. If the API server were compromised, an attacker could invoke `docker` directly.
2. **In-Memory Rate Limiter:** `rateBuckets` and `quotaBuckets` live in Node.js memory; restarting the server resets counters, and multi-instance deployments would need Redis-backed rate limiting.
3. **No User Authentication Yet:** Rate limits and quotas currently key off client IP (`ip:<addr>`) until institutional auth/JWT middleware populates `req.user.id`.
4. **Daemon Security Options:** Docker Desktop's LinuxKit VM uses `seccomp` (`profile=builtin`) and `cgroupns`, but AppArmor is not available in this host environment.
5. **Rootfs Read-Only Tradeoff:** Because `docker cp` writes `/code` into the container overlayfs before startup, `--read-only` rootfs cannot be enabled without switching to tar-streamed `stdin`/init or pre-created writable volumes.

---

## 6. Recommended Production Architecture

1. **Isolate Docker Socket Behind a Dedicated Execution Service:** Remove Docker CLI/socket access from the public-facing API server (`server/`). Have `server/` communicate only over Redis or an internal gRPC/TLS RPC with isolated execution workers, or use a restricted Docker socket proxy (e.g., `tecnativa/docker-socket-proxy`) allowing only container create/start/rm.
2. **MicroVM / Rootless Isolation:** Run untrusted student code in rootless Docker, gVisor (`runsc`), or Firecracker microVMs (e.g., Judge0 `isolate` + cgroups v2) on dedicated worker nodes with no access to internal VPC metadata (`169.254.169.254`) or database networks.
3. **Authentication & Redis-Backed Quotas:** Add institutional SSO/JWT authentication and store rate-limit/daily-quota counters in Redis so limits persist across restarts and replicas.
4. **Reverse Proxy & TLS:** Place Nginx/Caddy in front of `frontend` and `server` with TLS termination, WebSocket upgrade limits, and connection timeouts.
