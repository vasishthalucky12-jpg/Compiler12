const crypto = require('crypto');

const EXECUTOR_AUTH_TOKEN = process.env.EXECUTOR_AUTH_TOKEN;
if (!EXECUTOR_AUTH_TOKEN || Buffer.byteLength(EXECUTOR_AUTH_TOKEN, 'utf8') < 32) {
  console.error('FATAL: EXECUTOR_AUTH_TOKEN must be set and at least 32 bytes long.');
  process.exit(1);
}

function timingSafeMatch(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) {
    crypto.timingSafeEqual(b, b);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function isAuthorizedRequest(req) {
  const token = req && req.headers ? req.headers['x-executor-token'] : '';
  return timingSafeMatch(token, EXECUTOR_AUTH_TOKEN);
}

function requireInternalAuth(req, res, next) {
  if (!isAuthorizedRequest(req)) {
    return res.status(401).json({ error: 'Unauthorized internal request.' });
  }
  return next();
}

module.exports = {
  EXECUTOR_AUTH_TOKEN,
  timingSafeMatch,
  isAuthorizedRequest,
  requireInternalAuth,
};
