# Phase 5.4.0 — Provider-Independent Institutional Authentication Architecture

**Project:** Online Compiler & RCE Engine (`C:\Users\lakshman\Desktop\compiler`)  
**Mode:** Architecture Inspection & Design Only (zero source-code modifications)  
**Date:** 2026-12-18

---

## 1. Current Identity & Session State (Verified)

- **`server/src/auth.js`:** Does not exist.
- **`server/src/security.js`:**
  - `getClientKey(req)` checks `req.user && req.user.id` (unused hook) and otherwise falls back to `ip:${req.ip}`.
  - `resolveBatchOwner(req)` checks `req.user.id` and otherwise validates an anonymous HMAC-SHA256 signed token (`ownerId.expMs.sig`, 24h TTL) via `x-rce-session` header or `rce_sid` `HttpOnly; SameSite=Lax` cookie (`; Secure` under HTTPS).
  - Rate-limit key: `rce:rl:${clientKey}` (`ZSET` sliding window, `30 / 60s`).
  - Daily-quota key: `rce:dq:${YYYY-MM-DD}:${clientKey}` (UTC calendar day, `500 / day`).
- **`server/src/interactive.js`:** Generates per-connection `ownerId = crypto.randomBytes(16).toString('hex')` and per-run `sessionId = crypto.randomUUID()`, bound to the browser WebSocket and enforced by `executor-service`.
- **`executor-service/src/auth.js`:** Constant-time `x-executor-token` (`>= 32` bytes) authenticating internal HTTP/WS calls from `server/` and `workers/`.

---

## 2. Proposed Architecture

```mermaid
flowchart LR
    Browser["Browser (Monaco IDE)"] -->|"1. Authorization: Bearer <JWT>"| API["rce-server (API + Auth Middleware)"]
    IdP["External OIDC/JWT IdP(s)\n(Any Provider: RS256/ES256)"] -.->|"JWKS Public Keys (cached)"| API
    API -->|"2. POST /api/ws-ticket\n(short-lived single-use ticket)"| Redis["rce-redis (Authenticated)"]
    Browser -->|"3. WS /ws/terminal?ticket=<opaque>\n(+ Origin Check)"| API
    API -->|"4. GETDEL ticket (atomic consume)"| Redis
    API -->|"5. Internal WS + x-executor-token\n+ verified {ownerId, institutionId}"| Exec["rce-executor-service"]
    API -->|"6. BullMQ job + verified ownerId/institutionId"| Redis
    Redis --> Worker["rce-workers"] -->|"Internal HTTP + x-executor-token"| Exec
```

---

## 3. Standard Verified Identity Contract

Every authenticated request attaches a frozen `req.identity` (never populated from request body, query params, or unverified client headers):

```json
{
  "sub": "string (provider-unique immutable user ID)",
  "institution_id": "string (tenant UUID/slug, validated against allowlist/DB)",
  "role": "student | instructor | admin",
  "iss": "string (trusted issuer URL)",
  "aud": "string (expected API audience)",
  "iat": "number (unix seconds, not in future beyond skew)",
  "exp": "number (unix seconds, strictly > now)"
}
```

- **Validation rules:** Reject missing/extra-whitespace claims, `alg: "none"`, symmetric HS* tokens, expired tokens, future `iat` (`> 60s` clock skew), untrusted `iss`, mismatched `aud`, unknown/inactive `institution_id`, or unrecognized `role`.

---

## 4. Provider-Independent JWT Verification Middleware (`server/src/auth.js`)

1. **Algorithms:** Allowlist **only** `RS256` and `ES256` (asymmetric).
2. **Issuer & Audience Registry:** Map trusted `iss` → `{ jwksUri, audience, institutionIdClaim }` from configuration/database (multi-institution ready).
3. **JWKS Fetching & Key Rotation:** Fetch public keys by `kid` using a standard JWKS client with bounded cache TTL (e.g., `1h`), cooldown on unknown `kid` (prevents JWKS DoS), and automatic rotation refresh when an unknown valid-issuer `kid` arrives.
4. **Revocation / Disabled Accounts:** Check Redis deny-list / account-status cache (`rce:revoked:user:${institution_id}:${sub}`, `rce:revoked:jti:${jti}`) and fail closed (`503`) if revocation check fails on high-sensitivity actions.
5. **Separation of Concerns:**
   - *Authentication middleware:* Verifies JWT and attaches `req.identity`.
   - *Authorization middleware:* Enforces `requireRole(...)`, `requireInstitutionMatch(...)`, and resource ownership (`job.data.ownerId === req.identity.ownerKey`).

---

## 5. WebSocket Authentication Strategy (Single-Use Tickets)

Long-lived access/refresh JWTs **must not** be placed in WebSocket URL query strings (they leak into reverse-proxy logs and browser history).

1. **Issue:** Authenticated browser calls `POST /api/ws-ticket` with `Authorization: Bearer <JWT>`.
2. **Store:** Server generates `ticket = crypto.randomBytes(32).toString('base64url')`, stores JSON `{ sub, institution_id, role, origin, createdAt }` in Redis at `rce:wsticket:${sha256(ticket)}` with **`EX 30`** (30-second TTL).
3. **Consume:** Browser opens `wss://<host>/ws/terminal?ticket=<ticket>`. During the HTTP `upgrade` handler (after existing `Origin` allowlist validation):
   - Atomically consume via Redis **`GETDEL`** (strictly single-use; replay fails with `401`).
   - Verify `ticket.origin === req.headers.origin`.
   - Bind the resulting `{ sub, institution_id, role }` and server-generated `sessionId` to the WebSocket connection.
4. **Compatibility:** Existing `Origin` check, `x-executor-token`, `sessionId` + `ownerId` checks, `stdin`, `eof`, `stop`, and all 5 languages remain untouched.

---

## 6. Institution-Aware Redis Key Design

Preserving the Phase 5.3.2 atomic `ZSET` sliding-window Lua script:

| Purpose | Redis Key Pattern | Limit Type & TTL |
| :--- | :--- | :--- |
| **Per-student rolling rate limit** | `rce:rl:inst:{institution_id}:user:{sub}` | `ZSET` sliding window (`PEXPIRE = 60s`) |
| **Per-student daily quota** | `rce:dq:{YYYY-MM-DD}:inst:{institution_id}:user:{sub}` | UTC day integer (`EXPIRE` to midnight + `60s`) |
| **Per-institution daily/hourly quota** | `rce:iq:{YYYY-MM-DD}:inst:{institution_id}` | UTC day integer (`EXPIRE` to midnight + `60s`) |
| **Per-institution active concurrency** | `rce:conc:inst:{institution_id}` | Atomic Lua `INCR`/`DECR` with lease TTL |
| **Single-use WS ticket** | `rce:wsticket:{sha256(ticket)}` | `GETDEL`, `EX 30` |
| **Revocation / disabled user** | `rce:revoked:inst:{institution_id}:user:{sub}` | String flag (`EX` TTL) |

- Batch `ownerId` becomes `inst:${institution_id}:user:${sub}` so one student can never access another student's or institution's jobs.
- Redis unavailability continues to **fail closed (`503`)**.

---

## 7. Data Relationships (Future Database Schema Proposal)

- **`institutions`** (`id`, `slug`, `name`, `status`, `policy_id`, `created_at`)
- **`users`** (`id`, `iss`, `sub`, `email`, `status`, `created_at`, unique `(iss, sub)`)
- **`institution_memberships`** (`id`, `institution_id` FK, `user_id` FK, `role`, `status`, unique `(institution_id, user_id)`)
- **`execution_policies`** (`id`, `rate_per_min`, `daily_quota_user`, `daily_quota_institution`, `max_concurrent_institution`, `allowed_languages`)
- **`audit_events`** (`id`, `institution_id`, `user_id`, `mode`, `language`, `job_id`, `exit_code`, `created_at`)

Every query and execution policy is strictly scoped by `institution_id` to guarantee tenant isolation.

---

## 8. Security Risks & Mitigations

| Risk | Mitigation |
| :--- | :--- |
| **JWT algorithm confusion (`none` / HS256)** | Strict allowlist `['RS256', 'ES256']`; reject all others. |
| **Token leakage in WS URLs** | 30-second, single-use opaque ticket consumed via atomic `GETDEL`. |
| **JWKS endpoint DoS via bogus `kid`** | Cache JWKS + minimum cooldown between refreshes. |
| **Cross-institution IDOR** | Namespace `ownerId` and Redis keys by `institution_id`. |
| **Stolen/compromised session reuse** | Short JWT lifetime + Redis revocation deny-list. |
| **NAT throttling of whole campus** | Authenticated keys use `inst:{id}:user:{sub}`, never shared campus IP. |

---

## 9. Migration Plan (From Anonymous Sessions)

1. Introduce feature flag `AUTH_MODE=anonymous | hybrid | required` (default `anonymous` for local dev).
2. **`hybrid`:** Accept verified JWTs (`req.identity`) and fall back to anonymous `rce_sid` sessions with stricter IP-scoped limits during institutional rollout.
3. **`required`:** Disable anonymous fallback in production; require valid institutional JWTs and WS tickets for all execution endpoints.

---

## 10. Implementation Sequence (Phases 5.4.1–5.4.3)

- **Phase 5.4.1:** Implement `server/src/auth.js` (JWKS RS256/ES256 verifier, `AUTH_MODE` flag, revocation check) + unit tests with a local test RSA/EC keypair.
- **Phase 5.4.2:** Implement `POST /api/ws-ticket` + atomic `GETDEL` upgrade authentication in `server/src/index.js` and update `frontend/public/index.html`.
- **Phase 5.4.3:** Extend `server/src/security.js` Lua script for per-institution quotas/concurrency and update `docker-compose.yml` env docs.

---

## 11. Unresolved Architectural Decisions (Require Owner Input)

1. **Identity Provider Selection:** Which OIDC/JWT provider (e.g., Keycloak, Google Workspace, Microsoft Entra ID, Auth0, or campus LDAP-to-OIDC bridge) will be adopted?
2. **Database Engine:** PostgreSQL vs. SQLite/managed DB for `institutions`, `users`, `memberships`, `execution_policies`, and `audit_events`.
3. **Institution Mapping:** Will `institution_id` come directly from a custom JWT claim, or be mapped server-side from `iss` / email domain?
4. **Revocation Strictness:** Whether `/api/execute` should fail closed (`503`) if the DB is unavailable (Redis revocation cache mitigates normal runtime).
