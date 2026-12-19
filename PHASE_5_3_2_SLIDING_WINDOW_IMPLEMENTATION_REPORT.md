# Phase 5.3.2 — Redis Sliding-Window Rate Limiter Correction Report

**Project:** Online Compiler & RCE Engine (`C:\Users\lakshman\Desktop\compiler`)  
**Date:** 2026-12-18  
**Previous Audit:** [PHASE_5_3_1_RATE_LIMIT_AUDIT.md](file:///c:/Users/lakshman/Desktop/compiler/PHASE_5_3_1_RATE_LIMIT_AUDIT.md)  
**Result:** **15 / 15 Automated Tests Passed** (`maxInAny60s = 30`, down from `59` in Phase 5.3.1)

---

## 1. Files Changed

- [server/src/security.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/security.js) — Replaced the fixed-window `INCR` counter in `RATE_AND_QUOTA_LUA` with an atomic **Redis Sorted Set (`ZSET`) Sliding Window Log** using Redis `TIME`, unique member IDs (`now_ms .. ':' .. req_id`), `ZREMRANGEBYSCORE`, `ZCARD`, `ZRANGE`, `ZADD`, and `PEXPIRE`. Exported `RATE_AND_QUOTA_LUA` for direct test verification.
- Rebuilt and restarted `rce-server` container (`docker compose -f docker-compose.yml up -d --build --force-recreate server`).

No sandbox limits, worker concurrency, authentication rules, or production rate limits (`30 / 60s`, `500 / day`) were modified.

---

## 2. Lua Algorithm, Key Design & Atomicity Strategy

- **Rate-limit key:** `${KEY_PREFIX}:rl:${clientKey}` (Redis `ZSET`, score = Redis millisecond timestamp, member = `${now_ms}:${uuidv4()}`).
- **Daily-quota key:** `${KEY_PREFIX}:dq:${YYYY-MM-DD}:${clientKey}` (UTC calendar day, TTL = seconds to next UTC midnight + `60s` buffer).
- **Authoritative clock:** Redis `TIME` inside the Lua script (`now_ms = t[1] * 1000 + floor(t[2] / 1000)`), preventing clock skew across multiple API replicas.
- **Execution order (single atomic `EVAL`):**
  1. `ZREMRANGEBYSCORE rl_key '-inf' (now_ms - rl_window_ms)` — prunes expired timestamps.
  2. `ZCARD rl_key >= rl_max` — if reached, reads oldest score via `ZRANGE rl_key 0 0 WITHSCORES`, computes exact `retry_after_ms = max(1, oldest + rl_window_ms - now_ms)`, and returns `{0, 'rate', retry_after_ms, now_ms}` without mutating `dq_key`.
  3. Checks `dq_cur >= dq_max` before mutating either key.
  4. Only when both checks pass: `ZADD rl_key now_ms (now_ms .. ':' .. req_id)`, `PEXPIRE rl_key rl_window_ms`, and `INCR dq_key` (`EXPIRE` on `== 1`).
- **Fail-closed:** Returns `{ allowed: false, status: 503 }` if Redis is unavailable.

---

## 3. All 15 Automated Test Results (`phase5_3_2_suite.mjs`)

Rate-limiter tests ran against an isolated authenticated Redis container (`rce-redis-test-532`, port `16381`, removed afterward); regression tests ran against the live production Compose stack (`:5000`).

| # | Test | Status | Actual Observation |
| :--- | :--- | :---: | :--- |
| 1 | First request accepted | **PASS** | `tsMs=1797615200608` |
| 2 | Exactly 30 requests accepted in rolling window | **PASS** | `total=30`, `window=1797615259412..1797615259433` |
| 3 | Request 31 rejected (`429`) | **PASS** | `status=429`, `retryAfter=2s` |
| 4 | Request eligible once oldest expires | **PASS** | `afterAllowed=1`, `afterRejected=29` |
| 5 | Boundary burst: `<= 30` in ANY rolling 60s window | **PASS** | **`maxInAny60s=30`** (`afterAllowed=1`, `afterRejected=29`) |
| 6 | 15 simultaneous requests (limit `5`) → exactly `5` accepted | **PASS** | `allowed=5`, `rejected=10`, `totalElapsed=1ms` |
| 7 | Two independent API instances share state (`:5031`, `:5032`) | **PASS** | `statuses=202,202,202,202,429` |
| 8 | Rate-limit rejection does not increment daily quota | **PASS** | `dqBefore=30`, `dqAfter=30` |
| 9 | Daily quota enforced & resets on UTC midnight key rollover | **PASS** | `seq=1,1,1,0`, `nextUtcDay=1` |
| 10 | Redis failure returns `503` (fail closed) | **PASS** | `allowed=false`, `status=503` |
| 11 | Redis auth remains mandatory (`NOAUTH`) | **PASS** | `rejected=true` |
| 12 | Batch ownership / IDOR protection | **PASS** | `owner=IDOR_532`, `unauth=403` |
| 13 | All 5 languages execute | **PASS** | `5/5 exit=0` |
| 14 | Interactive `stdin`, `EOF`, `Stop` | **PASS** | `io=0`, `eof=0`, `stop=130` |
| 15 | No orphan containers remain | **PASS** | `orphans=0` |

---

## 4. Boundary Burst Test Timestamps (All 31 Accepted Requests)

```json
[
  1797615200608,
  1797615259415, 1797615259417, 1797615259418, 1797615259419, 1797615259420,
  1797615259421, 1797615259421, 1797615259422, 1797615259423, 1797615259423,
  1797615259424, 1797615259424, 1797615259425, 1797615259426, 1797615259426,
  1797615259427, 1797615259427, 1797615259428, 1797615259428, 1797615259429,
  1797615259429, 1797615259430, 1797615259430, 1797615259431, 1797615259431,
  1797615259432, 1797615259432, 1797615259433, 1797615259433,
  1797615260946
]
```

- Request #1 (`1797615200608`) expired before request #31 (`1797615260946`, elapsed `60,338 ms`).
- Duplicate millisecond timestamps (e.g., `1797615259421`) were preserved accurately without collision because each member includes a unique UUID suffix.
- Across all 31 accepted timestamps, the maximum count in any rolling 60,000 ms window was strictly **30**.

---

## 5. Performance & Memory Observations

- **Benchmark:** 100 active identities × 30 requests each (`3,000` Lua `EVAL` calls via `redis.pipeline()`).
- **Total elapsed time:** `165 ms` (**`0.055 ms`** average per operation).
- **Redis memory delta:** `123,136` bytes (**`120 KB`** total, or `~1.2 KB` per active user with a full 30-entry window).
- Keys expire automatically via `PEXPIRE` (`60s` for `rl`) and `EXPIRE` (next UTC midnight + `60s` for `dq`).

---

## 6. Remaining Limitations

1. **Daily Quota Boundary:** Daily quota (`dq:YYYY-MM-DD:<clientKey>`) remains a fixed UTC calendar-day bucket (not a rolling 24h window), matching the Phase 5.3 design.
2. **Institutional Auth Pending:** Rate limits remain IP-keyed until SSO/JWT middleware populates `req.user.id`.
