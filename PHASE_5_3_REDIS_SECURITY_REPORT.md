# Phase 5.3 — Redis-Backed Rate Limiting & Production Secret Hardening Report

**Project:** Online Compiler & RCE Engine (`C:\Users\lakshman\Desktop\compiler`)  
**Date:** 2026-12-18

---

## 1. Files Changed

- [server/src/security.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/security.js) — Removed `EXECUTOR_AUTH_TOKEN` secret derivation; made `SESSION_SECRET` mandatory (`>= 32` bytes, fail fast); replaced in-memory `Map`s with atomic Redis Lua rate limiting & daily quota enforcement (fail-closed on Redis error).
- [server/src/index.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/index.js) — Calls `initRateLimiter(connection)`, awaits `checkRateAndQuota(clientKey)`, and sets `Retry-After` header on `429`/`503`.
- [server/src/interactive.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/interactive.js) — Awaits `checkRateAndQuota(clientKey)` and returns `limit.status` (`429` or `503`) on rejection.
- [docker-compose.yml](file:///c:/Users/lakshman/Desktop/compiler/docker-compose.yml) — Added required `SESSION_SECRET=${SESSION_SECRET:?SESSION_SECRET must be set}` to `server.environment`.
- `.env` (local, gitignored) — Added independent random 32-byte `SESSION_SECRET` (never logged or committed). `.env.example` already documents the placeholder.

---

## 2. Secret Validation Behavior

- `SESSION_SECRET` must be set and at least **32 bytes** (`Buffer.byteLength(SESSION_SECRET, 'utf8') >= 32`); otherwise `server` logs a `FATAL` message (never printing the value) and exits with code `1`.
- Zero fallback or derivation from `EXECUTOR_AUTH_TOKEN` remains.
- `EXECUTOR_AUTH_TOKEN` remains independently validated (`>= 32` bytes) across `executor-service`, `server`, and `workers`.

---

## 3. Redis Key Design & Atomicity Strategy

- **Rate-limit key:** `${KEY_PREFIX}:rl:${clientKey}` (default prefix `rce`, TTL = `RATE_WINDOW_MS` = `60s`, default max `30`).
- **Daily-quota key:** `${KEY_PREFIX}:dq:${YYYY-MM-DD}:${clientKey}` (UTC date boundary, TTL = seconds until next UTC midnight `+ 60s` buffer, default max `500`).
- **Identity (`clientKey`):** Uses `user:${req.user.id}` when authenticated (NAT-safe so students behind one institutional IP get separate quotas), falling back to `ip:${req.ip}` (respecting explicit `TRUST_PROXY`, never trusting arbitrary forwarded headers).
- **Atomicity (Single Lua Script `RATE_AND_QUOTA_LUA`):**
  1. Checks both `rl_key` and `dq_key` before incrementing either.
  2. Returns `{0, 'rate', pttl}` or `{0, 'quota', ttl * 1000}` if either limit is reached (with `Retry-After` seconds).
  3. Only increments both counters and sets `PEXPIRE`/`EXPIRE` on first hit when allowed.
- **Fail-Closed Error Handling:** If Redis is uninitialized or `eval()` fails, returns `{ allowed: false, status: 503, retryAfterSec: 5 }` — never silently permitting unlimited execution.

---

## 4. Automated Test Results (`phase5_3_suite.mjs`)

Unit/multi-instance Redis tests ran against an isolated temporary authenticated Redis (`rce-redis-test`, port `16379`, cleaned up afterward) without modifying production limits; regression tests ran against the live production Compose stack (`:5000`).

| # | Test | Status | Actual Observed Result |
| :--- | :--- | :---: | :--- |
| 1 | Missing `SESSION_SECRET` fails fast | **PASS** | `exit=1` |
| 2 | Short `SESSION_SECRET` (`< 32 B`) fails fast | **PASS** | `exit=1` |
| 3 | Valid independent secrets start 2 API instances (`:5011`, `:5012`) | **PASS** | `A=true, B=true` |
| 4 | Two API instances share Redis rate limit (`4` -> 5th=`429`) | **PASS** | `statuses=[202,202,202,202,429], retryAfter=60s` |
| 5 | Concurrent race test (`15` simultaneous, max=`5`) | **PASS** | `allowed=5, rejected429=10` (Lua atomicity verified) |
| 6 | Expired rate-limit window resets (`1200 ms`) | **PASS** | `allowed=true` |
| 7 | Daily quota enforced & resets on key rollover | **PASS** | `seq=1,1,1,0, afterReset=1` |
| 8 | Redis authentication remains mandatory (`NOAUTH`) | **PASS** | `rejected=true` |
| 9 | Redis failure fails closed (`503`) | **PASS** | `allowed=false, status=503` |
| 10 | Batch ownership / IDOR protection | **PASS** | `owner=IDOR_OK, unauth=403` |
| 11 | All 5 languages execute | **PASS** | `5/5 exit=0` |
| 12 | Interactive `stdin`, `EOF`, `Stop` | **PASS** | `io=0, eof=0, stop=130` |
| 13 | No orphan containers remain | **PASS** | `orphans=0` |

---

## 5. Multi-Instance Evidence & Remaining Limitations

- **Verified:** Two independent `server/src/index.js` processes (`:5011` and `:5012`) sharing one authenticated Redis enforced the combined rate limit (`2 + 2` allowed, 5th rejected `429` with `Retry-After: 60`).
- **Remaining Limitations (deferred beyond Phase 5.3):**
  1. Institutional SSO/JWT authentication is not yet implemented (`req.user.id` hook is ready).
  2. Multi-executor VM discovery/routing and per-instance `rce.executor_id` orphan reaping are not yet implemented.
  3. Live HTTPS/WSS edge termination (Nginx/Caddy) and WireGuard/mTLS internal transport are deployment-time prerequisites.

