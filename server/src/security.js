const crypto = require('crypto');

const SESSION_SECRET = process.env.SESSION_SECRET;
if (!SESSION_SECRET || Buffer.byteLength(SESSION_SECRET, 'utf8') < 32) {
  console.error('FATAL: SESSION_SECRET must be set and at least 32 bytes long.');
  process.exit(1);
}

const RATE_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS) || 60000;
const RATE_MAX_REQUESTS = Number(process.env.RATE_LIMIT_MAX_EXECUTIONS) || 30;
const DAILY_QUOTA_MAX = Number(process.env.USER_DAILY_QUOTA) || 500;
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS) || 24 * 60 * 60 * 1000;
const KEY_PREFIX = process.env.RATE_LIMIT_KEY_PREFIX || 'rce';

let redisClient = null;

function initRateLimiter(client) {
  redisClient = client;
}

// Atomic Redis Sliding Window Log (ZSET) + Daily Quota enforcement.
// Uses Redis server TIME as the authoritative clock to avoid skew across API replicas.
// Returns: { allowed (1|0), reason ("ok"|"rate"|"quota"), retryAfterMs, nowMs }
const RATE_AND_QUOTA_LUA = `
local rl_key = KEYS[1]
local dq_key = KEYS[2]
local rl_max = tonumber(ARGV[1])
local rl_window_ms = tonumber(ARGV[2])
local dq_max = tonumber(ARGV[3])
local dq_ttl_sec = tonumber(ARGV[4])
local req_id = ARGV[5]

local t = redis.call('TIME')
local now_ms = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local cutoff_ms = now_ms - rl_window_ms

-- 1. Prune expired entries outside the rolling window
redis.call('ZREMRANGEBYSCORE', rl_key, '-inf', cutoff_ms)

-- 2. Check rolling rate limit
local rl_cur = redis.call('ZCARD', rl_key)
if rl_cur >= rl_max then
  local oldest = redis.call('ZRANGE', rl_key, 0, 0, 'WITHSCORES')
  local retry_after_ms = rl_window_ms
  if oldest[2] then
    retry_after_ms = math.max(1, (tonumber(oldest[2]) + rl_window_ms) - now_ms)
  end
  return {0, 'rate', retry_after_ms, now_ms}
end

-- 3. Check daily quota before mutating either key
local dq_cur = tonumber(redis.call('GET', dq_key) or '0')
if dq_cur >= dq_max then
  local ttl = redis.call('TTL', dq_key)
  if ttl < 0 then ttl = dq_ttl_sec end
  return {0, 'quota', ttl * 1000, now_ms}
end

-- 4. Both checks passed: record unique sliding-window event & increment daily quota
redis.call('ZADD', rl_key, now_ms, tostring(now_ms) .. ':' .. req_id)
redis.call('PEXPIRE', rl_key, rl_window_ms)

local new_dq = redis.call('INCR', dq_key)
if new_dq == 1 then
  redis.call('EXPIRE', dq_key, dq_ttl_sec)
end

return {1, 'ok', 0, now_ms}
`;

function getUtcDayInfo(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const nextMidnight = Date.UTC(year, d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
  const ttlSec = Math.max(60, Math.ceil((nextMidnight - nowMs) / 1000) + 60);
  return { dateStr: `${year}-${month}-${day}`, ttlSec };
}

function timingSafeMatch(aStr, bStr) {
  if (typeof aStr !== 'string' || typeof bStr !== 'string') return false;
  const a = Buffer.from(aStr, 'utf8');
  const b = Buffer.from(bStr, 'utf8');
  if (a.length !== b.length) {
    crypto.timingSafeEqual(b, b);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function signSessionPayload(ownerId, expMs) {
  const payload = `${ownerId}.${expMs}`;
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function issueBatchSession() {
  const ownerId = crypto.randomBytes(16).toString('hex');
  const expMs = Date.now() + SESSION_TTL_MS;
  return {
    ownerId,
    token: signSessionPayload(ownerId, expMs),
    expMs,
  };
}

function verifyBatchSessionToken(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [ownerId, expStr, sig] = parts;
  if (!/^[a-f0-9]{32}$/.test(ownerId) || !/^\d+$/.test(expStr) || !/^[a-f0-9]{64}$/.test(sig)) {
    return null;
  }
  const expMs = Number(expStr);
  if (Date.now() > expMs) return null;

  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(`${ownerId}.${expStr}`)
    .digest('hex');
  if (!timingSafeMatch(sig, expectedSig)) return null;
  return ownerId;
}

function parseCookies(cookieHeader) {
  const out = {};
  if (typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function resolveBatchOwner(req) {
  // Future institutional auth hook: if upstream auth middleware sets req.user.id, use it directly.
  if (req.user && typeof req.user.id === 'string' && req.user.id.length > 0) {
    return { ownerId: `user:${req.user.id}`, token: null, isNew: false };
  }
  const headerToken = req.headers && req.headers['x-rce-session'];
  const cookies = parseCookies(req.headers && req.headers.cookie);
  const rawToken = typeof headerToken === 'string' ? headerToken : cookies.rce_sid;

  const verifiedOwner = verifyBatchSessionToken(rawToken);
  if (verifiedOwner) {
    return { ownerId: verifiedOwner, token: rawToken, isNew: false };
  }
  return null;
}

function getClientKey(req) {
  // Authenticated institutional user identity gets its own quota (NAT-safe).
  if (req.user && req.user.id) {
    return `user:${req.user.id}`;
  }
  // Uses Express req.ip (respecting explicit trust proxy config) or raw socket remoteAddress.
  // Never blindly trusts client-supplied X-Forwarded-For headers.
  const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
  return `ip:${ip}`;
}

async function checkRateAndQuota(clientKey) {
  if (!redisClient) {
    return {
      allowed: false,
      status: 503,
      retryAfterSec: 5,
      reason: 'Rate-limit service unavailable. Please retry shortly.',
    };
  }

  const { dateStr, ttlSec } = getUtcDayInfo();
  const rlKey = `${KEY_PREFIX}:rl:${clientKey}`;
  const dqKey = `${KEY_PREFIX}:dq:${dateStr}:${clientKey}`;
  const reqId = crypto.randomUUID();

  try {
    const res = await redisClient.eval(
      RATE_AND_QUOTA_LUA,
      2,
      rlKey,
      dqKey,
      RATE_MAX_REQUESTS,
      RATE_WINDOW_MS,
      DAILY_QUOTA_MAX,
      ttlSec,
      reqId
    );
    const [allowedNum, code, retryAfterMs, nowMs] = res;
    if (Number(allowedNum) === 1) {
      return { allowed: true, tsMs: Number(nowMs) };
    }
    const retryAfterSec = Math.max(1, Math.ceil(Number(retryAfterMs) / 1000));
    if (code === 'quota') {
      return {
        allowed: false,
        status: 429,
        retryAfterSec,
        tsMs: Number(nowMs),
        reason: `Daily execution quota exceeded (${DAILY_QUOTA_MAX} executions/day). Retry in ${retryAfterSec}s.`,
      };
    }
    return {
      allowed: false,
      status: 429,
      retryAfterSec,
      tsMs: Number(nowMs),
      reason: `Rate limit exceeded (${RATE_MAX_REQUESTS} executions per ${Math.round(RATE_WINDOW_MS / 1000)}s). Retry in ${retryAfterSec}s.`,
    };
  } catch (err) {
    console.error('[Security] Redis rate-limit check failed (failing closed):', err.message);
    return {
      allowed: false,
      status: 503,
      retryAfterSec: 5,
      reason: 'Rate-limit service unavailable. Please retry shortly.',
    };
  }
}

module.exports = {
  initRateLimiter,
  getClientKey,
  checkRateAndQuota,
  issueBatchSession,
  resolveBatchOwner,
  timingSafeMatch,
  RATE_AND_QUOTA_LUA,
  RATE_MAX_REQUESTS,
  RATE_WINDOW_MS,
  DAILY_QUOTA_MAX,
  SESSION_TTL_MS,
};
