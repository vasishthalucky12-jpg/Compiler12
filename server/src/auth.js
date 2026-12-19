const jwt = require('jsonwebtoken');
const jwksClient = require('jwks-rsa');

const ALLOWED_ALGORITHMS = new Set(['RS256', 'ES256']);
const VALID_MODES = new Set(['anonymous', 'hybrid', 'required']);

function loadAuthConfig(env = process.env) {
  const mode = (env.AUTH_MODE || 'anonymous').trim().toLowerCase();
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid AUTH_MODE "${mode}". Must be anonymous, hybrid, or required.`);
  }
  if (env.NODE_ENV === 'production' && mode === 'anonymous' && env.ALLOW_ANONYMOUS_IN_PROD !== 'true') {
    throw new Error('AUTH_MODE=anonymous is forbidden in production unless ALLOW_ANONYMOUS_IN_PROD=true.');
  }

  const clockSkewSec = Math.max(0, Math.min(300, Number(env.AUTH_CLOCK_SKEW_SEC) || 60));
  const jwksCacheMaxAgeMs = Math.max(60000, Number(env.AUTH_JWKS_CACHE_MAX_AGE_MS) || 60 * 60 * 1000);
  const jwksRequestsPerMinute = Math.max(1, Number(env.AUTH_JWKS_RATE_LIMIT_PER_MIN) || 10);

  const issuers = [];
  if (env.AUTH_ISSUERS_JSON) {
    let parsed;
    try {
      parsed = JSON.parse(env.AUTH_ISSUERS_JSON);
    } catch {
      throw new Error('AUTH_ISSUERS_JSON is not valid JSON.');
    }
    if (!Array.isArray(parsed)) {
      throw new Error('AUTH_ISSUERS_JSON must be a JSON array.');
    }
    for (const item of parsed) {
      if (!item || typeof item.issuer !== 'string' || typeof item.jwksUri !== 'string' || typeof item.audience !== 'string') {
        throw new Error('Each entry in AUTH_ISSUERS_JSON must have string issuer, jwksUri, and audience.');
      }
      issuers.push({
        issuer: item.issuer.trim(),
        jwksUri: item.jwksUri.trim(),
        audience: item.audience.trim(),
      });
    }
  } else if (env.AUTH_ISSUER || env.AUTH_JWKS_URI || env.AUTH_AUDIENCE) {
    if (!env.AUTH_ISSUER || !env.AUTH_JWKS_URI || !env.AUTH_AUDIENCE) {
      throw new Error('AUTH_ISSUER, AUTH_JWKS_URI, and AUTH_AUDIENCE must all be set together.');
    }
    issuers.push({
      issuer: env.AUTH_ISSUER.trim(),
      jwksUri: env.AUTH_JWKS_URI.trim(),
      audience: env.AUTH_AUDIENCE.trim(),
    });
  }

  if ((mode === 'hybrid' || mode === 'required') && issuers.length === 0) {
    throw new Error(`AUTH_MODE=${mode} requires at least one configured trusted issuer.`);
  }

  return { mode, clockSkewSec, jwksCacheMaxAgeMs, jwksRequestsPerMinute, issuers };
}

function createAuthMiddleware(options = {}) {
  const config = options.config || loadAuthConfig(options.env || process.env);
  const issuerMap = new Map();

  for (const item of config.issuers) {
    const client = jwksClient({
      jwksUri: item.jwksUri,
      cache: true,
      cacheMaxEntries: 10,
      cacheMaxAge: config.jwksCacheMaxAgeMs,
      rateLimit: true,
      jwksRequestsPerMinute: config.jwksRequestsPerMinute,
      timeout: 5000,
    });
    issuerMap.set(item.issuer, { ...item, client });
  }

  async function verifyBearerToken(token) {
    const decoded = jwt.decode(token, { complete: true });
    if (!decoded || typeof decoded !== 'object' || !decoded.header || !decoded.payload) {
      const err = new Error('Malformed JWT.');
      err.status = 401;
      throw err;
    }

    const { alg, kid } = decoded.header;
    if (typeof alg !== 'string' || !ALLOWED_ALGORITHMS.has(alg)) {
      const err = new Error('Unsupported JWT algorithm.');
      err.status = 401;
      throw err;
    }
    if (typeof kid !== 'string' || kid.trim().length === 0) {
      const err = new Error('Missing JWT kid header.');
      err.status = 401;
      throw err;
    }

    // Peek issuer strictly to select a pre-configured trusted JWKS client (prevents SSRF).
    const rawIssuer = decoded.payload.iss;
    if (typeof rawIssuer !== 'string' || !issuerMap.has(rawIssuer)) {
      const err = new Error('Untrusted token issuer.');
      err.status = 401;
      throw err;
    }

    const issuerEntry = issuerMap.get(rawIssuer);
    let signingKey;
    try {
      const key = await issuerEntry.client.getSigningKey(kid);
      signingKey = key.getPublicKey();
    } catch (jwksErr) {
      const isNotFound =
        jwksErr &&
        (jwksErr.name === 'SigningKeyNotFoundError' ||
          /unable to find a signing key/i.test(jwksErr.message || ''));
      const err = new Error(isNotFound ? 'Unknown signing key.' : 'Authentication key service unavailable.');
      err.status = isNotFound ? 401 : 503;
      throw err;
    }

    let verified;
    try {
      verified = jwt.verify(token, signingKey, {
        algorithms: Array.from(ALLOWED_ALGORITHMS),
        issuer: issuerEntry.issuer,
        audience: issuerEntry.audience,
        clockTolerance: config.clockSkewSec,
      });
    } catch (verifyErr) {
      const err = new Error('Invalid or expired token.');
      err.status = 401;
      throw err;
    }

    if (!verified || typeof verified !== 'object') {
      const err = new Error('Invalid token payload.');
      err.status = 401;
      throw err;
    }

    if (typeof verified.sub !== 'string' || verified.sub.trim().length === 0) {
      const err = new Error('Missing required subject claim.');
      err.status = 401;
      throw err;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof verified.iat !== 'number' || verified.iat > nowSec + config.clockSkewSec) {
      const err = new Error('Invalid or future iat claim.');
      err.status = 401;
      throw err;
    }
    if (typeof verified.exp !== 'number') {
      const err = new Error('Missing required exp claim.');
      err.status = 401;
      throw err;
    }

    // Cryptographic identity ONLY. Institutional membership, role, and institution_id
    // are intentionally NOT trusted from token claims until verified against authority in later phases.
    return Object.freeze({
      sub: verified.sub.trim(),
      iss: verified.iss,
      aud: verified.aud,
      iat: verified.iat,
      exp: verified.exp,
      nbf: typeof verified.nbf === 'number' ? verified.nbf : null,
      jti: typeof verified.jti === 'string' ? verified.jti : null,
    });
  }

  async function authenticateRequest(req, res, next) {
    // Never trust client-supplied identity headers/body for authentication.
    delete req.identity;
    delete req.user;

    const authHeader = req.headers && req.headers.authorization;
    const hasAuthHeader = typeof authHeader === 'string' && authHeader.length > 0;

    if (config.mode === 'anonymous' && !hasAuthHeader) {
      return next();
    }

    if (!hasAuthHeader) {
      if (config.mode === 'required') {
        return res.status(401).json({ error: 'Authentication required.' });
      }
      // hybrid mode with no Authorization header falls through to anonymous session handling
      return next();
    }

    if (config.mode === 'anonymous') {
      // Even in anonymous mode, do not silently downgrade a malformed/invalid credential
      if (!authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Invalid Authorization header format.' });
      }
      if (issuerMap.size === 0) {
        return res.status(401).json({ error: 'JWT authentication is not configured.' });
      }
    }

    const parts = authHeader.split(' ');
    if (parts.length !== 2 || parts[0] !== 'Bearer' || !parts[1]) {
      return res.status(401).json({ error: 'Invalid Authorization header format.' });
    }

    try {
      const identity = await verifyBearerToken(parts[1]);
      req.identity = identity;
      // Compatibility hook for existing rate-limiter / ownership interfaces (no unverified role/institution).
      req.user = Object.freeze({ id: `${identity.iss}|${identity.sub}` });
      return next();
    } catch (err) {
      const status = err.status === 503 ? 503 : 401;
      return res.status(status).json({ error: err.message });
    }
  }

  return { config, authenticateRequest, verifyBearerToken };
}

module.exports = {
  ALLOWED_ALGORITHMS,
  loadAuthConfig,
  createAuthMiddleware,
};
