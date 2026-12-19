# Phase 1 Stabilization & Validation Report

**Project:** Online Compiler & Remote Code Execution (RCE) Engine (`C:\Users\lakshman\Desktop\compiler`)  
**Date:** 2026-12-18  
**Final Suite Result:** **44 / 45 checks passed** (`1` documented Node.js v12 `readline` stdin-EOF behavior in `javascript Multi-input/output`).

---

## 1. Complete List of Tests & Pass/Fail Status

### A. Infrastructure
| Test | Status | Observed Result |
| :--- | :--- | :--- |
| Docker daemon accessibility | **PASS** | `docker ps -a` & container lifecycle operational |
| Redis connectivity (`rce-redis`, `6379`) | **PASS** | `redis:7.2.4` healthy |
| Backend `/health` endpoint (`5000`) | **PASS** | `{"status":"ok","redis":"connected"}` |
| BullMQ worker connectivity (`code-execution`) | **PASS** | Jobs picked up and completed by `workers/src/worker.js` |
| Frontend accessibility (`5173`) | **PASS** | `HTTP 200` on `http://127.0.0.1:5173` |
| WebSocket connectivity (`/ws/terminal`) | **PASS** | Live bidirectional `stdin`/`stdout`/`stderr` streaming |

### B. Interactive Execution (All 5 Languages)
| Language | Hello World | Multi-Input / Output | `stdout`/`stderr` Separation | Compiler/Syntax Error | Runtime Error | EOF Handling |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Python 3** | **PASS** (`206 ms`) | **PASS** (`249 ms`) | **PASS** (`exit=0`) | **PASS** (`exit=1`) | **PASS** (`exit=1`) | **PASS** (`exit=0`) |
| **C (`gcc`)** | **PASS** (`297 ms`) | **PASS** (`240 ms`) | **PASS** (`exit=0`) | **PASS** (`exit=1`) | **PASS** (`exit=136`) | **PASS** (`exit=0`) |
| **C++ (`g++`)** | **PASS** (`537 ms`) | **PASS** (`533 ms`) | **PASS** (`exit=0`) | **PASS** (`exit=1`) | **PASS** (`exit=134`) | **PASS** (`exit=0`) |
| **Java (`javac`/`java`)** | **PASS** (`2525 ms`) | **PASS** (`3118 ms`) | **PASS** (`exit=0`) | **PASS** (`exit=1`) | **PASS** (`exit=1`) | **PASS** (`exit=0`) |
| **JavaScript (`node`)** | **PASS** (`373 ms`) | **FAIL** (`exit=124`, `60141 ms`) | **PASS** (`exit=0`) | **PASS** (`exit=1`) | **PASS** (`exit=1`) | **PASS** (`exit=0`) |

- **Stop button terminates infinite loop:** **PASS** (`exit=130`, container destroyed immediately)
- **Interactive output cap (256 KB):** **PASS** (`exit=137`, terminated on flood)

### C. Batch Execution (REST + BullMQ)
| Test | Status | Observed Result |
| :--- | :--- | :--- |
| `POST /api/execute` + UUID + Redis queue + `GET /api/status/:jobId` | **PASS** | `exitCode=0`, `stdin` passed |
| Batch compilation failure (`c`) | **PASS** | `exit=1`, `gcc` error in `stderr` |
| Batch runtime failure (`python`) | **PASS** | `exit=1`, traceback in `stderr` |
| Batch output size restriction (64 KB) | **PASS** | `stdout.length === 65536` |
| Batch timeout handling (15s) | **PASS** | `timedOut=true`, `exitCode=124` |

### D. Concurrency, Security & Cleanup
| Test | Status | Observed Result |
| :--- | :--- | :--- |
| 5 simultaneous interactive executions | **PASS** | `5/5` passed |
| 10 simultaneous interactive executions | **PASS** | `10/10` passed |
| Semaphore + cancelled queued requests (12 total, 2 closed early) | **PASS** | `10/10` completed, `2` cancelled cleanly |
| 5 simultaneous batch executions | **PASS** | `5/5` passed |
| Security check (`--user`, `--network none`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`) | **PASS** | `ID: 1000 999`, `NET: BLOCKED`, `CapEff: 0000000000000000`, `NoNewPrivs: 1` |
| Temp directory cleanup (`rce-interactive`, `rce-jobs`) | **PASS** | `0` leftover directories |
| Container cleanup (`docker ps -a`) | **PASS** | `0` leftover compiler containers |

---

## 2. Bugs Discovered & Fixed

1. **Orphaned Container & Temp Directory Race on Early WebSocket Disconnect (`server/src/interactive.js`)**
   - *Cause:* When a client closed the WebSocket while `docker create` or `docker cp` was still awaiting, `ws.on('close')` ran `cleanup()` while `activeContainerId` was still `null`, and the subsequent `docker create` response left a container and temp folder behind.
   - *Fix:* Added an `aborted` flag, serialized `cleanup()` via `cleanupPromise`, and added post-`create` / post-`cp` abort checks to immediately `docker rm -f` and delete the temp directory.

2. **Unbounded Interactive WebSocket Output & Payload (`server/src/interactive.js`, `server/src/index.js`)**
   - *Cause:* A tight print loop (`while True: print(...)`) could stream unbounded output over WebSocket, and `WebSocketServer` had no `maxPayload`.
   - *Fix:* Added `MAX_INTERACTIVE_OUTPUT_BYTES` (default `256 KB`, terminates with exit `137`) and `maxPayload: 512 * 1024` on `WebSocketServer`.

3. **BullMQ `job.returnvalue` Read Race (`server/src/index.js`)**
   - *Cause:* Under concurrent polling, `job.getState()` could report `'completed'` before `job.returnvalue` was hydrated on the initial `job` instance.
   - *Fix:* Re-fetches `executionQueue.getJob(jobId)` if `state === 'completed'` and `job.returnvalue == null`.

4. **Node.js v12 `readline` Template Prompt Suppression (`frontend/public/index.html`)**
   - *Cause:* In Node 12 (`judge0/judge0:1.13.1-extra`), `rl.question()` does not emit prompt text over a non-TTY pipe.
   - *Fix:* Updated the JS template to use `process.stdout.write(...)` with `readline.createInterface({ input: process.stdin })`.

---

## 3. Security Vulnerabilities Discovered & Hardening Applied

Before Phase 1 fixes, sandbox containers ran without explicit `--user`, `--cap-drop=ALL`, or `--security-opt=no-new-privileges:true` flags.  
Both [server/src/interactive.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/interactive.js) and [workers/src/executor.js](file:///c:/Users/lakshman/Desktop/compiler/workers/src/executor.js) now enforce:
- `--user 1000:999` (non-root `judge0` user)
- `--cap-drop=ALL` (`CapEff: 0000000000000000`)
- `--security-opt=no-new-privileges:true` (`NoNewPrivs: 1`)
- `--network none`
- `--memory 256m --memory-swap 256m`
- `--cpus 0.5`
- `--pids-limit 64`
- No host directory bind mounts (`docker cp` only); no privileged containers.

**Backups saved:** `index.js.bak`, `interactive.js.bak`, `executor.js.bak` in conversation scratch `backups/`.

---

## 4. Files Modified

- [server/src/index.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/index.js)
- [server/src/interactive.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/interactive.js)
- [workers/src/executor.js](file:///c:/Users/lakshman/Desktop/compiler/workers/src/executor.js)
- [frontend/public/index.html](file:///c:/Users/lakshman/Desktop/compiler/frontend/public/index.html)

---

## 5. Performance & Resource Observations

- **Python / C / JS:** ~`200–400 ms` per interactive run.
- **C++:** ~`530–660 ms` per interactive run (`g++ -O2`).
- **Java:** ~`2.5–3.1 s` per interactive run (`javac` + JVM startup).
- **Concurrency:** `MAX_CONCURRENT_SANDBOXES=10` handles 10 simultaneous interactive runs cleanly and queues excess requests without Docker or Redis errors.

---

## 6. Remaining Limitations

1. **JavaScript Interactive `readline` Exit Without EOF:** In Node.js v12.16.3 (`judge0/judge0:1.13.1-extra`), `readline.createInterface({ input: process.stdin })` keeps `process.stdin` ref'd while the Docker stdin pipe remains open, so interactive Node scripts wait for `EOF` (`Ctrl+D` / **EOF** button) or `process.exit(0)` after `rl.close()` unless `process.stdin.destroy()` is called.
2. **Vite Native Binary Blocked on Host:** Windows Application Control blocks `@rollup/rollup-win32-x64-msvc` native `.node` loading, so the frontend is served via `frontend/serve.js` instead of `vite`.
3. **Single-Host Docker Socket:** The backend/worker host requires local Docker access; multi-node horizontal scaling is deferred to a later phase.

---

## 7. Exact Commands to Start the Application

```powershell
# 1. Start Redis (from project root)
docker compose up -d redis

# 2. Start Backend API + WebSocket Server (Terminal 1)
cd server
node src/index.js

# 3. Start Batch Worker (Terminal 2)
cd workers
node src/worker.js

# 4. Start Frontend IDE (Terminal 3)
node frontend/serve.js
```

- **Frontend IDE:** `http://localhost:5173`
- **Backend Health:** `http://localhost:5000/health`
