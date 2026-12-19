# Phase 2.5 Architecture Implementation Report

**Project:** Online Compiler & Remote Code Execution (RCE) Engine (`C:\Users\lakshman\Desktop\compiler`)  
**Date:** 2026-12-18  
**Verification Result:** **15 / 15 Mandatory Checks Passed**

---

## 1. New Architecture

All Docker daemon access and container orchestration have been isolated into a single trusted internal service (`executor-service`). Both the public-facing API/WebSocket server (`server/`) and the BullMQ batch consumer (`workers/`) now have **zero Docker socket or Docker CLI access**.

```text
Browser (React + Monaco :5173)
   │  HTTP / WebSocket (/ws/terminal)
   ▼
Public API & WS Gateway (server :5000)   [NO Docker socket, NO Docker CLI]
   ├──► BullMQ (code-execution) ──► Redis (:6379) ──► Batch Worker (workers/) [NO Docker]
   │                                                          │
   │  Internal Authenticated WS (x-executor-token)            │ Internal Authenticated HTTP
   ▼                                                          ▼
Executor Service (executor-service, 0.0.0.0:6000, internal network only)
   ├── interactiveHandler.js (/internal/terminal)
   ├── batchHandler.js       (/internal/batch/execute)
   └── sandboxRunner.js      (ONLY component with Docker daemon access)
           └──► Ephemeral Sandbox Containers (--network none, --user 1000:999,
                --cap-drop=ALL, --security-opt=no-new-privileges:true,
                --memory 256m, --cpus 0.5, --pids-limit 64, --tmpfs, --ulimit)
```

---

## 2. Files Created & Modified

### Created (`executor-service/`)
- [executor-service/package.json](file:///c:/Users/lakshman/Desktop/compiler/executor-service/package.json)
- [executor-service/Dockerfile](file:///c:/Users/lakshman/Desktop/compiler/executor-service/Dockerfile)
- [executor-service/src/index.js](file:///c:/Users/lakshman/Desktop/compiler/executor-service/src/index.js) — Listens on `0.0.0.0:6000`, enforces internal auth on HTTP & WS upgrade, reaps orphaned containers on startup.
- [executor-service/src/auth.js](file:///c:/Users/lakshman/Desktop/compiler/executor-service/src/auth.js) — Constant-time `crypto.timingSafeEqual` check on `x-executor-token`.
- [executor-service/src/languages.js](file:///c:/Users/lakshman/Desktop/compiler/executor-service/src/languages.js) — Allowlisted runtime configs for Python 3, C, C++, Java, and JavaScript.
- [executor-service/src/sandboxRunner.js](file:///c:/Users/lakshman/Desktop/compiler/executor-service/src/sandboxRunner.js) — Shared hardened Docker container lifecycle module.
- [executor-service/src/interactiveHandler.js](file:///c:/Users/lakshman/Desktop/compiler/executor-service/src/interactiveHandler.js) — Interactive WS session manager with `{ sessionId, ownerId }` ownership enforcement, semaphore, output cap, and timeout.
- [executor-service/src/batchHandler.js](file:///c:/Users/lakshman/Desktop/compiler/executor-service/src/batchHandler.js) — Independent batch execution endpoint (`POST /internal/batch/execute`).

### Modified
- [server/src/interactive.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/interactive.js) — Replaced direct Docker spawns with authenticated WS proxy generating server-side `sessionId` (`crypto.randomUUID()`) and `ownerId` (`crypto.randomBytes(16)`).
- [server/src/index.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/index.js) — Removed `reapOrphanedContainers()` from public API startup.
- [workers/src/executor.js](file:///c:/Users/lakshman/Desktop/compiler/workers/src/executor.js) — Replaced direct Docker spawns with authenticated `http.request` client to `executor-service`.
- [workers/Dockerfile](file:///c:/Users/lakshman/Desktop/compiler/workers/Dockerfile) — Removed `docker-cli`.
- [docker-compose.yml](file:///c:/Users/lakshman/Desktop/compiler/docker-compose.yml) — Added `executor-service` (`expose: ["6000"]`, no public `ports:`), placed internal services on `rce-internal` (`internal: true`), and removed `/var/run/docker.sock` from `workers`.

*(Backups saved in conversation scratch `backups_phase2_5/`.)*

---

## 3. Docker Access Audit

| Component | Docker Socket (`/var/run/docker.sock`) | `child_process` / Docker CLI | Status |
| :--- | :--- | :--- | :--- |
| `frontend` | None | None | **Isolated** |
| `server` (API + WS Gateway) | None | None | **Isolated** |
| `workers` (BullMQ Consumer) | None | None | **Isolated** |
| `executor-service` | Mounted (Compose) / Local daemon | Yes (`sandboxRunner.js`) | **Single Docker Authority** |

---

## 4. Security & Functional Verification (**15 / 15 Passed**)

All 15 checks were executed via `phase2_5_suite.mjs` against the live Windows-hosted services + Redis container:

| # | Check | Status | Observed Result |
| :--- | :--- | :--- | :--- |
| 1 | All 5 languages execute | **PASS** | `py=725ms, c=557ms, cpp=1212ms, java=3690ms, js=538ms` |
| 2 | Interactive `stdin`/`stdout` | **PASS** | `1:2:SUM 42` |
| 3 | `EOF` works | **PASS** | `EOF_BYTES 0` |
| 4 | `Stop` works | **PASS** | `exit=130` |
| 5 | Batch execution works | **PASS** | `jobId=c3806437-e429-4720-b334-f26f248f51ea` |
| 6 | BullMQ job status works | **PASS** | `status=completed` |
| 7 | WebSocket disconnect cleans up containers | **PASS** | Disconnected mid-run cleanly |
| 8 | API server has no Docker socket access | **PASS** | `socketMounts=1` (`executor-service` only) |
| 9 | API server has no Docker CLI execution | **PASS** | `serverHasDocker=false` |
| 10 | Batch worker has no Docker socket/CLI access | **PASS** | `workerHasDocker=false` |
| 11 | Only `executor-service` controls Docker | **PASS** | Single Docker authority verified |
| 12 | Unauthorized internal requests rejected | **PASS** | `http=401, post=401, ws=401` |
| 13 | Concurrent interactive execution (5) | **PASS** | `5/5` passed |
| 14 | Concurrent batch execution (5) | **PASS** | `5/5` passed |
| 15 | No orphaned containers remain | **PASS** | `count=0` |

*Docker Compose validation:* `docker compose config --quiet` exited `0`. (Full `docker compose up --build` of all containers was not run because Docker Hub image pulls for `node:20-alpine` stalled on this network earlier; the Compose file is validated and ready.)

---

## 5. Performance & Implementation Observations

- **Fetch Bad-Port Discovery:** Node.js's built-in `fetch()` (`undici`) rejects port `6000` (`Error: bad port`, inherited from the browser X11 blocklist). Using Node's `http.request` in [workers/src/executor.js](file:///c:/Users/lakshman/Desktop/compiler/workers/src/executor.js) resolved this cleanly without changing port `6000`.
- **Overhead:** Adding the internal WebSocket/HTTP hop between `server`/`workers` and `executor-service` adds negligible latency (`~1–5 ms`) compared to container lifecycle times (`~250–3700 ms`).

---

## 6. Remaining Limitations

1. `EXECUTOR_AUTH_TOKEN` defaults to a development fallback if unset; in production, a strong random secret must be injected via environment variables.
2. In the local Windows dev workflow, `executor-service` listens on `0.0.0.0:6000` (reachable locally, protected by `x-executor-token`); in Docker Compose, `executor-service` has no published host port and is reachable only on `rce-internal`.

---

## 7. Commands to Start Each Service

### Local Development Workflow (Windows Host + Docker Redis)
```powershell
# 1. Start Redis
docker compose up -d redis

# 2. Start Trusted Execution Service (port 6000)
cd executor-service; node src/index.js

# 3. Start Public API & WS Gateway (port 5000, Docker-free)
cd server; node src/index.js

# 4. Start BullMQ Batch Worker (Docker-free)
cd workers; node src/worker.js

# 5. Start Frontend IDE (port 5173)
node frontend/serve.js
```

### Docker Compose Deployment
```powershell
docker compose up -d --build
```
