'use strict';
/**
 * Admin authentication: HS256 JSON Web Tokens on node:crypto.
 *
 * Hand-rolled on purpose so the mechanics stay visible for review:
 * header.payload.signature, HMAC signing, expiry check, and constant-time
 * signature comparison (never ===, which leaks timing). A production
 * project may swap in the `jsonwebtoken` library; the middleware contract
 * (401 without a valid admin Bearer <redacted> stays the same.
 */
const crypto = require('node:crypto');

// Minimal HS256 JWT implementation on top of node:crypto.
// Deliberately hand-rolled (instead of a dependency) so the mechanics —
// header.payload.signature, HMAC signing, expiry check — stay visible.
// In production, a vetted library such as `jsonwebtoken` is also fine.

function base64url(input) {
  return Buffer.from(input).toString('base64url');
}

function signJwt(payload, secret, expiresInSeconds) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);
  const body = { ...payload, iat: now, exp: now + expiresInSeconds };
  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(body))}`;
  const signature = crypto
    .createHmac('sha256', secret)
    .update(unsigned)
    .digest('base64url');
  return `${unsigned}.${signature}`;
}

function verifyJwt(token, secret) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('Malformed token');
  const [headerPart, payloadPart, signaturePart] = parts;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${headerPart}.${payloadPart}`)
    .digest();
  const actual = Buffer.from(signaturePart, 'base64url');
  // Constant-time comparison: never compare signatures with ===.
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw new Error('Invalid signature');
  }
  const payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
  if (payload.exp && Math.floor(Date.now() / 1000) >= payload.exp) {
    throw new Error('Token expired');
  }
  return payload;
}

// Express middleware: rejects requests without a valid admin Bearer token.
function requireAdmin(config) {
  return (req, res, next) => {
    const header = req.get('authorization') || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Missing Bearer token' });
    try {
      const payload = verifyJwt(token, config.jwtSecret);
      if (payload.role !== 'admin') {
        return res.status(403).json({ error: 'Admin role required' });
      }
      req.user = payload;
      return next();
    } catch (err) {
      return res.status(401).json({ error: `Invalid token: ${err.message}` });
    }
  };
}

module.exports = { signJwt, verifyJwt, requireAdmin };
