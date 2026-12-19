# Phase 5.2 — P0 Security & Deployment Hardening Report

**Project:** Online Compiler & RCE Engine (`C:\Users\lakshman\Desktop\compiler`)  
**Date:** 2026-12-18  
**Previous Audit:** [PHASE_5_1_PRODUCTION_ARCHITECTURE_AUDIT.md](file:///c:/Users/lakshman/Desktop/compiler/PHASE_5_1_PRODUCTION_ARCHITECTURE_AUDIT.md)  
**Scope:** Fix the three P0 issues (`P5-01`, `P5-02`, `P5-04`) without modifying Docker sandbox limits, worker concurrency, Redis rate limiting, or multi-executor routing.

---

## 1. Files Changed

- [server/src/index.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/index.js)
- [server/src/security.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/security.js)
- [frontend/public/index.html](file:///c:/Users/lakshman/Desktop/compiler/frontend/public/index.html)

---

## 2. Exact Security Changes

### A. Strict WebSocket Origin Validation (`P5-01`)
- Built `ALLOWED_ORIGINS` (`Set`) from comma-separated `WS_ALLOWED_ORIGINS || CORS_ORIGIN` (default `http://localhost:5173`).
- Server fails fast (`process.exit(1)`) if the allowlist is empty or contains wildcard `*`.
- Updated Express `cors()` to check `ALLOWED_ORIGINS.has(origin)`.
- Switched `WebSocketServer` to `noServer: true` and added `httpServer.on('upgrade', ...)`:
  - Unknown paths return `HTTP/1.1 404 Not Found` and destroy the socket.
  - Missing or untrusted `Origin` headers return `HTTP/1.1 403 Forbidden` and destroy the socket **before** calling `wss.handleUpgrade()` or allocating executor resources.
- Existing executor auth (`x-executor-token`) and session ownership (`sessionId` + `ownerId`) remain unchanged.

### B. Trusted Proxy Configuration (`P5-02`)
- Added `parseTrustProxy(process.env.TRUST_PROXY)` in [server/src/index.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/index.js):
  - Defaults to `false` (safe for direct local development without a reverse proxy).
  - Fails fast (`process.exit(1)`) if `TRUST_PROXY=true` (disallows blindly trusting all proxies).
  - Accepts explicit proxy IPs/CIDRs (comma-separated) or an explicit integer hop count.
- Applied `app.set('trust proxy', TRUST_PROXY)`.
- Removed blind `req.headers['x-forwarded-for']` parsing from `getClientKey(req)` in [server/src/security.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/security.js); now uses `req.ip || (req.socket && req.socket.remoteAddress) || 'unknown'`.

### C. Dynamic WebSocket URL (`P5-04`)
- Replaced hardcoded `const WS_URL = 'ws://localhost:5000/ws/terminal';` in [frontend/public/index.html](file:///c:/Users/lakshman/Desktop/compiler/frontend/public/index.html) with `resolveWsUrl()`:
  - Uses `wss:` when `window.location.protocol === 'https:'` and `ws:` when `http:`.
  - Connects to `${protocol}//${window.location.hostname}:5000/ws/terminal` when served directly on dev port `5173`, and same-origin `${protocol}//${window.location.host}/ws/terminal` otherwise (behind a reverse proxy).

---

## 3. Test Cases & Actual Results

Rebuilt and restarted `rce-server` and `rce-frontend`, then executed `phase5_2_suite.mjs` plus fail-fast startup checks:

| # | Test Case | Status | Actual Observed Result |
| :--- | :--- | :---: | :--- |
| 1 | Allowed `Origin` (`http://localhost:5173`) succeeds | **PASS** | `status=101` |
| 2 | Untrusted `Origin` (`https://evil.example.com`) rejected | **PASS** | `status=403` |
| 3 | Missing `Origin` rejected | **PASS** | `status=403` |
| 4 | Unknown WS path (`/ws/other`) rejected | **PASS** | `status=404` |
| 5 | Wildcard `CORS_ORIGIN=*` fails fast | **PASS** | `exit=1` (`FATAL: CORS_ORIGIN / WS_ALLOWED_ORIGINS must be an explicit allowlist without wildcards (*).`) |
| 6 | `TRUST_PROXY=true` fails fast | **PASS** | `exit=1` (`FATAL: TRUST_PROXY=true is disallowed; specify explicit proxy IPs/CIDRs or a hop count.`) |
| 7 | Dynamic `resolveWsUrl()` logic | **PASS** (code/unit) | `dev=ws://localhost:5000/ws/terminal`, `https=wss://compiler.example.edu/ws/terminal`, `httpProd=ws://compiler.internal:8080/ws/terminal` |
| 8 | Containerized frontend HTML serves `resolveWsUrl()` | **NOTE** | `rce-frontend` runs `vite` (`frontend/index.html` + `frontend/src/App.jsx`, which uses REST `VITE_API_URL`), not `frontend/public/index.html` (which is served by `frontend/serve.js` in direct host dev mode). |
| 9 | All 5 languages interactive | **PASS** | `py=310ms, c=373ms, cpp=1082ms, java=3330ms, js=275ms` |
| 10 | `stdin`/`stdout`, `EOF`, `Stop` | **PASS** | `io=0, eof=0, stop=130` |
| 11 | Batch execution & IDOR ownership | **PASS** | `owner=200` (`BAT_OK`), `unauth=403` |
| 12 | `X-Forwarded-For` spoofing blocked | **PASS** | `429` triggered at attempt `22` (total `31 > 30/min` from same socket IP) |
| 13 | Managed container cleanup (post-drain) | **PASS** | `2` batch jobs were still draining at end of burst; re-checked `docker ps -a --filter "label=rce.managed=true"` -> **0** remaining |

---

## 4. Remaining Security Risks & Notes

1. **Frontend Entrypoint Divergence:** `frontend/serve.js` serves the WebSocket interactive IDE (`frontend/public/index.html`), while `frontend/Dockerfile` runs `vite` serving the older React REST UI (`frontend/src/App.jsx`). Aligning the containerized frontend to serve the interactive IDE (and proxying `/ws/terminal` + `/api` via Nginx) is recommended before production deployment.
2. **Deferred to Later Phases (per Phase 5.2 rules):** Institutional SSO/JWT (`req.user.id`), distinct mandatory `SESSION_SECRET`, Redis-backed rate limiting, WireGuard/mTLS internal transport, and per-instance `rce.executor_id` orphan reaping.

---

## 5. Required Production Reverse-Proxy Settings (Nginx Example)

Set on `rce-server`:
- `CORS_ORIGIN=https://compiler.example.edu`
- `WS_ALLOWED_ORIGINS=https://compiler.example.edu`
- `TRUST_PROXY=127.0.0.1` (or the reverse proxy container/VPC IP/CIDR)

```nginx
location /api/ {
    proxy_pass http://127.0.0.1:5000;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}

location /ws/terminal {
    proxy_pass http://127.0.0.1:5000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Origin $http_origin;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 90s;
    proxy_send_timeout 90s;
}
```
