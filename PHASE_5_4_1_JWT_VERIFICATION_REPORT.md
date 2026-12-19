# Phase 5.4.1 — JWT Verification Middleware Report

**Project:** Online Compiler & RCE Engine (`C:\Users\lakshman\Desktop\compiler`)  
**Date:** 2026-12-18  
**Result:** **18 / 18 Automated Tests Passed**

---

## 1. Files Changed & Created

- **Created:** [server/src/auth.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/auth.js) — Provider-independent `RS256`/`ES256` JWT verification middleware with `jwks-rsa` caching/rotation, `AUTH_MODE` handling, and frozen `req.identity` normalization.
- **Modified:**
  - [server/package.json](file:///c:/Users/lakshman/Desktop/compiler/server/package.json) — Added `jsonwebtoken` and `jwks-rsa`.
  - [server/src/index.js](file:///c:/Users/lakshman/Desktop/compiler/server/src/index.js) — Initializes `createAuthMiddleware()` (fail fast on invalid config) and applies `auth.authenticateRequest` to `POST /api/execute` and `GET /api/status/:jobId`.
  - [.env.example](file:///c:/Users/lakshman/Desktop/compiler/.env.example) — Documented `AUTH_MODE`, `AUTH_ISSUER`, `AUTH_JWKS_URI`, `AUTH_AUDIENCE`, `AUTH_ISSUERS_JSON`, `AUTH_CLOCK_SKEW_SEC`, `AUTH_JWKS_CACHE_MAX_AGE_MS`, and `AUTH_JWKS_RATE_LIMIT_PER_MIN`.

---

## 2. Authentication Middleware Architecture

- **Strict Asymmetric Allowlist:** Only `RS256` and `ES256` are accepted (`HS256`, `none`, etc. rejected with `HTTP 401`).
- **SSRF-Safe Multi-Issuer Lookup:** Peeks `payload.iss` solely to select a pre-configured trusted `jwks-rsa` client from `issuerMap`; untrusted issuers are rejected (`401`) without making any network request.
- **JWKS Caching & Rotation:** Uses `jwks-rsa` with `cache: true`, `cacheMaxEntries: 10`, `cacheMaxAge: 3600000 ms` (1h), `rateLimit: true` (`10 req/min`), and `timeout: 5000 ms`. New `kid` values from a trusted issuer trigger automatic refresh; unreachable JWKS returns `HTTP 503` (fail safe).
- **Claim Validation:** Verifies signature, `alg`, `kid`, `iss`, `aud`, `exp`, `nbf` (when present), `iat` (must not be `> now + clockSkewSec`), and non-empty `sub`.
- **Separation of AuthN and AuthZ:** Produces frozen `req.identity = Object.freeze({ sub, iss, aud, iat, exp, nbf, jti })`. Unverified `institution_id` and `role` token claims are intentionally **excluded** until institutional membership verification is implemented in a later phase.
- **Modes (`AUTH_MODE`):**
  - `anonymous` — allowed in development; **fails fast in `NODE_ENV=production`** unless `ALLOW_ANONYMOUS_IN_PROD=true`. Invalid `Authorization` headers still return `401`.
  - `hybrid` — missing header falls through to anonymous session handling; **invalid `Authorization` header returns `401`** (no silent downgrade).
  - `required` — missing or invalid `Authorization` header returns `401`.

---

## 3. Environment Variables Example

```env
AUTH_MODE=hybrid
AUTH_ISSUER=https://idp.example.edu/
AUTH_JWKS_URI=https://idp.example.edu/.well-known/jwks.json
AUTH_AUDIENCE=rce-compiler-api
AUTH_CLOCK_SKEW_SEC=60
AUTH_JWKS_CACHE_MAX_AGE_MS=3600000
AUTH_JWKS_RATE_LIMIT_PER_MIN=10
```

Multi-issuer configuration is supported via `AUTH_ISSUERS_JSON`.

---

## 4. Test Cases & Actual Results (`phase5_4_1_suite.mjs`)

Executed with locally generated 2048-bit RSA (`rsa-key-1`, `rsa-key-2`) and P-256 EC (`ec-key-1`) test keypairs served over a local HTTP JWKS server, plus live Docker Compose regression checks:

| # | Test | Status | Actual Result |
| :--- | :--- | :---: | :--- |
| 1 | Valid `RS256` token | **PASS** | `sub=student-123, frozen=true` |
| 2 | Valid `ES256` token | **PASS** | `sub=student-123` |
| 3 | Invalid signature | **PASS** | `status=401` |
| 4 | Unsupported algorithms (`HS256`, `none`) | **PASS** | `hs256=401, none=401` |
| 5 | Expired token | **PASS** | `status=401` |
| 6 | Future `iat` | **PASS** | `status=401` |
| 7 | Invalid `nbf` | **PASS** | `status=401` |
| 8 | Wrong issuer | **PASS** | `status=401` |
| 9 | Wrong audience | **PASS** | `status=401` |
| 10 | Missing `sub` claim | **PASS** | `status=401` |
| 11 | Unknown signing key (`kid`) | **PASS** | `status=401` |
| 12 | JWKS key rotation (`rsa-key-2` added) | **PASS** | `sub=student-123` |
| 13 | JWKS service unavailable | **PASS** | `status=503` |
| 14 | Hybrid mode rejects invalid Bearer, allows missing header | **PASS** | `bad=401, noHdr=true` |
| 15 | Anonymous mode works in dev & blocked in prod | **PASS** | `devNext=true, prodBlocked=true` |
| 16 | Required mode rejects missing header | **PASS** | `status=401` |
| 17 | Identity injection ignored & `role`/`institution_id` omitted | **PASS** | `keys=sub,iss,aud,iat,exp,nbf,jti` |
| 18 | Existing compiler regression (batch, IDOR, WS, orphans) | **PASS** | `bat=REG_541, idor=403, ws=true, orphans=0` |

---

## 5. Intact Controls & Remaining Limitations

- **Confirmed Intact:** `executor-service/src/auth.js` (`x-executor-token`), Phase 5.3.2 Redis `ZSET` sliding-window rate limiter, Docker sandbox isolation, and WebSocket `Origin` validation were not modified.
- **Remaining Limitations (Next Phases):**
  - WebSocket single-use ticket authentication (`POST /api/ws-ticket` + `GETDEL`) is **Phase 5.4.2**.
  - Institutional membership/role authority and per-institution quotas/concurrency are **Phase 5.4.3**.
  - Token revocation / disabled-account deny-list check is not yet wired.
