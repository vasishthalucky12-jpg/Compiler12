# Phase 5.3.1 — Redis Rate Limiter Semantics Audit

**Project:** Online Compiler & RCE Engine (`C:\Users\lakshman\Desktop\compiler`)  
**Mode:** Read-Only Audit (no source code, configuration, or production Redis data modified)  
**Date:** 2026-12-18

---

## 1. Verdict

**NO — the Phase 5.3 Redis Lua rate limiter does NOT enforce a rolling (sliding) 60-second interval.**

It implements a **Fixed Window Counter** anchored to the first request in a window. A client can send **59 accepted requests within 1.52 seconds** (up to **2× the configured limit** across a window boundary, empirically demonstrated below).

---

## 2. Algorithm Classification

- **Current Redis implementation ([server/src/security.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/security.js#L23-L56)):** **Fixed Window Counter**
  - Key: `${KEY_PREFIX}:rl:${clientKey}` (Redis string integer).
  - Lua logic:
    ```lua
    local rl_cur = tonumber(redis.call('GET', rl_key) or '0')
    if rl_cur >= rl_max then
      local pttl = redis.call('PTTL', rl_key)
      if pttl < 0 then pttl = rl_window_ms end
      return {0, 'rate', pttl}
    end
    ...
    local new_rl = redis.call('INCR', rl_key)
    if new_rl == 1 then
      redis.call('PEXPIRE', rl_key, rl_window_ms)
    end
    ```
  - `PEXPIRE` is set **only once** when `new_rl == 1` (opening a rigid 60-second bucket). When the TTL expires, the entire counter drops instantly from `30` to `0`, permitting an immediate full burst of `30` more requests.

---

## 3. Original vs. Current Behavior

| Property | Original In-Memory (`backups_phase3_1/server_security.js.bak`) | Current Redis (`server/src/security.js`) |
| :--- | :--- | :--- |
| **Algorithm** | **Sliding Window Log** (`hits.filter(ts => now - ts < RATE_WINDOW_MS)`) | **Fixed Window Counter** (`INCR` + `PEXPIRE` on `== 1`) |
| **Max accepted in any rolling 60s** | Strictly `30` | Up to **`60`** (`2×` limit across a window boundary) |
| **Shared across API replicas** | No (process-local `Map`) | Yes (shared authenticated Redis) |
| **Atomic check-and-increment** | Single-threaded JS event loop only | Yes (single Redis Lua script) |
| **Daily quota algorithm** | Rolling 24h from first hit (`now - windowStart >= 86400000`) | Fixed UTC calendar day (`dq:YYYY-MM-DD:<clientKey>`) |
| **Behavior when Redis is down** | N/A | **Fails closed (`HTTP 503`)** |

---

## 4. Boundary-Condition Burst Test Evidence

Executed via scratch script `phase5_3_1_audit.mjs` against an isolated temporary authenticated Redis container (`rce-redis-audit-531`, port `16380`, removed afterward) configured with `RATE_LIMIT_MAX_EXECUTIONS=30`, `RATE_LIMIT_WINDOW_MS=60000`, `USER_DAILY_QUOTA=500`. Production Redis and source files were untouched.

| Step | Timestamp (UTC) | Observed Result |
| :--- | :--- | :--- |
| **1. Open Window #1 (req #1)** | `2026-12-18T17:30:04.286Z` | `allowed=true`, `rlPttlMs=59999`, `dqTtlSec=23456` (`expectedDqTtlSec=23456`, diff=`0s`) |
| **2. Burst before boundary (reqs #2–#30)** | `17:31:03.096Z` → `17:31:03.125Z` | **`29 / 29` allowed** (`30` total in window 1) |
| **3. Extra request (#31, rejected)** | `~17:31:03.125Z` | `allowed=false`, `status=429`, `retryAfterSec=2`, `rlPttlAtRejectMs=1160`, **`dqBeforeReject=30 === dqAfterReject=30`** |
| **4. Wait past boundary** | `+1,460 ms` | Window #1 key expired |
| **5. Burst after boundary (reqs #32–#61)** | `17:31:04.595Z` → `17:31:04.616Z` | **`30 / 30` allowed** |

**Key measurement:** **`59` requests accepted within `1,520 ms` (1.52 seconds)** — and `60` accepted within `60,330 ms` of `t0` (`dqAfterBurst=60`).

---

## 5. Additional Verification Results

| Check | Status | Actual Evidence |
| :--- | :---: | :--- |
| Rate-limit rejection does **not** increment daily quota | **PASS** | `dqBeforeReject=30`, `dqAfterReject=30` (`dqUnchangedOnReject=true`) |
| Daily quota enforcement atomic inside Lua | **PASS** | Single `EVAL` checks both `rl_key` and `dq_key` before any `INCR` |
| Rate-limit TTL is set accurately | **PASS** | `rlPttlMs=59999` for `60000 ms` window |
| Daily quota TTL matches next UTC midnight + 60s buffer | **PASS** | `dqTtlSec=23456`, `expectedDqTtlSec=23456` (`diff=0s`) |
| Two independent API instances share state | **PASS** | Alternating `:5021`/`:5022` (limit `4`) → `[202, 202, 202, 202, 429]` |
| Redis failure fails closed | **PASS** | Disconnected Redis returned `{ allowed: false, status: 503 }` |

---

## 6. Security Implications

- A client can exploit the fixed-window reset to trigger **up to `2×` the intended rate** (`59–60` executions in ~1–2 seconds) at every minute boundary, creating short CPU/container spikes on `executor-service`.
- Daily quota (`500/day`) is still enforced accurately and is not bypassed by the short-window burst.
- **Note on Phase 5.3 wording:** The Phase 5.3 report correctly verified atomicity, cross-instance sharing, TTL reset, and fail-closed behavior, but did not catch the semantic regression from **sliding window log** (original) to **fixed window counter** (Redis).

---

## 7. Recommended Correction (Not Implemented — Audit Only)

Replace the fixed-window `INCR` key in `RATE_AND_QUOTA_LUA` with an atomic **Redis Sliding Window Log** using a Sorted Set (`ZSET`):

1. `ZREMRANGEBYSCORE rl_key '-inf' (now_ms - rl_window_ms)` to prune expired timestamps.
2. `ZCARD rl_key` — if `>= rl_max`, compute exact `retryAfterMs` from the oldest member score (`ZRANGE rl_key 0 0 WITHSCORES`) and return `{0, 'rate', retryAfterMs}` without incrementing `dq_key`.
3. Check `dq_cur >= dq_max` before mutating either key.
4. `ZADD rl_key now_ms (now_ms .. ':' .. req_id)` (unique member prevents timestamp collisions under concurrent bursts) and `PEXPIRE rl_key rl_window_ms`.
5. `INCR dq_key` and set `EXPIRE` on first hit.

This preserves exact equivalence with the original rolling 60-second semantics while remaining atomic across multiple API instances (memory cost: at most 30 short entries per active client IP/user).
